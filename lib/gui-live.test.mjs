/**
 * The desktop window's Live tab, built but not shown.
 *
 * `PINGLAB_GUI_LIVETEST=1 powershell.exe -File PingLab.ps1` drives the shipped bridge and the
 * shipped `Update-Live`: a five-second watch of a loopback host this process keeps answering on
 * TCP and UDP, then a real tracert to loopback. The assertions read the ListView rows, the
 * summary label and the text panel back from the controls, so the numbers are the ones the
 * window drew, not the ones the engine returned.
 *
 * A second run points the same tab at a host that answers TCP and keeps silent on UDP: the
 * panel must say why the UDP line has no figure instead of printing a dash beside "ms".
 *
 * A third run points it at a port with nothing listening: no handshake completes, so the panel
 * must say that instead of offering a figure, and the rows must name the state they saw.
 *
 * The window can only be built on Windows; elsewhere the suite says so and passes.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { freePort, listenPair } from "./loopback.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

if (process.platform !== "win32") {
  console.log("the GUI live test builds a WinForms window, so it only runs on Windows");
  console.log("\nall GUI live checks passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "pinglab-gui-live-"));

// Both directions to measure: the window must show TCP and UDP figures.
const { udp, tcp, port } = await listenPair({ echo: true });
// The same shape with its UDP socket bound but never replying: the query stays unanswered
// while every TCP handshake still measures.
const { udp: silentUdp, tcp: silentTcp, port: silentPort } = await listenPair({ echo: false });

/**
 * Run the shipped window's self-test once against `target` and return what it reported.
 * `expect` names the shape of watch the window asserts: "figures" (default) or "no-handshake".
 */
async function runGuiLive(target, name, expect = "figures") {
  const dataDir = mkdtempSync(join(dir, `${name}-`));
  const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "PingLab.ps1")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PINGLAB_DATA_DIR: dataDir,
      PINGLAB_PS_STUB: join(ROOT, "lib", "ps-fake.mjs"),
      PINGLAB_UPDATE_URL: "http://127.0.0.1:9/releases/latest",
      // The UDP finder needs a prompt; the window is tested on the refusal it gets without one.
      PINGLAB_ELEVATION: "refuse",
      PINGLAB_GUI_LIVETEST: "1",
      PINGLAB_LIVE_TEST_TARGET: target,
      PINGLAB_LIVE_TEST_EXPECT: expect,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let out = "";
  let err = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (err += b));

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the GUI live self-test did not finish in 180 s\nstdout:\n${out}\nstderr:\n${err}`));
    }, 180_000);
    child.once("exit", (status) => {
      clearTimeout(timer);
      resolve(status);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  const line = String(out)
    .split(/\r?\n/)
    .find((l) => l.startsWith("GUILIVETEST "));
  assert.ok(line, `no GUILIVETEST line (exit ${code})\nstdout:\n${out}\nstderr:\n${err}`);
  const resultFile = line.slice("GUILIVETEST ".length).trim();
  assert.ok(existsSync(resultFile), `the self-test result file was not written: ${resultFile}`);
  const seen = JSON.parse(readFileSync(resultFile, "utf8"));
  const failed = Object.entries(seen.checks || {}).filter(([, check]) => !check.ok);
  assert.equal(code, 0, `the GUI live self-test failed\nexit ${code}\n${JSON.stringify(failed, null, 2)}\nstdout:\n${out}\nstderr:\n${err}`);
  return seen;
}

console.log("gui live tab");

try {
  const seen = await runGuiLive(`127.0.0.1:${port}`, "answered");
  assert.ok(seen.rows.length >= 2, `the grid has sample rows: ${JSON.stringify(seen.rows)}`);
  const numeric = seen.rows.filter((row) => /^\d+\.\d$/.test(row.tcp));
  assert.ok(numeric.length >= 2, `the TCP cells carry measured latency: ${JSON.stringify(seen.rows)}`);
  assert.match(seen.summary, /finished after \d+ samples/, `the summary says the watch finished: ${seen.summary}`);
  assert.match(seen.text, /TCP path: avg \d+\.\d ms \| p95 \d+\.\d ms \| jitter \d+\.\d ms/, "the panel carries the real figures");
  assert.match(seen.text, /UDP query: avg \d+\.\d ms/, "and the UDP direction");
  assert.match(seen.text, /unanswered, not as packet loss/, "and the loss caveat");
  assert.ok(seen.trace, "the route trace returned");
  assert.equal(seen.trace.host, "127.0.0.1");
  assert.ok(seen.trace.hops.length >= 1, "with at least one hop");
  assert.match(seen.text, /Route to 127\.0\.0\.1/, "the route block is in the panel");

  console.log(`  watch       ${seen.rows.length} rows, ${numeric.length} with a measured TCP figure`);
  console.log(`  summary     ${seen.summary}`);
  console.log(`  trace       ${seen.trace.hops.length} hop(s), ${seen.trace.sentence}`);

  // The Find UDP button, driven through its handler: the engine's sentence, and the tab idle.
  const finder = seen.checks["udp-finder"];
  assert.ok(finder?.ok, `the Find UDP button reports the missing rights: ${JSON.stringify(finder)}`);
  assert.match(finder.detail, /administrator rights/, "with the engine's sentence, not one of its own");
  assert.ok(seen.checks["udp-idle"]?.ok, `the tab stayed idle: ${JSON.stringify(seen.checks["udp-idle"])}`);
  console.log(`  find udp    ${finder.detail}`);

  // A TCP-only target is unverified: the row and the panel must say so, in the engine's words.
  assert.ok(seen.checks["unverified-row"]?.ok, `the row labels it unverified: ${JSON.stringify(seen.checks["unverified-row"])}`);
  assert.ok(
    seen.checks["unverified-note"]?.ok,
    `the panel names login, store or telemetry: ${JSON.stringify(seen.checks["unverified-note"])}`,
  );
  console.log(`  unverified  ${seen.checks["unverified-row"].detail}`);

  // A captured UDP flow is probable, not confirmed: the row must say which, and the panel must
  // carry the engine's sentence about the other services the same process can talk to.
  assert.ok(seen.checks["probable-row"]?.ok, `the row labels it probable: ${JSON.stringify(seen.checks["probable-row"])}`);
  assert.ok(
    seen.checks["probable-note"]?.ok,
    `the panel names voice, telemetry and matchmaking: ${JSON.stringify(seen.checks["probable-note"])}`,
  );
  console.log(`  probable    ${seen.checks["probable-row"].detail}`);

  const silent = await runGuiLive(`127.0.0.1:${silentPort}`, "silent");
  const probes = silent.text.match(/no answer to the query, (\d+) unanswered probes?/);
  assert.ok(probes, `the panel says why the UDP line has no figure: ${silent.text}`);
  assert.doesNotMatch(silent.text, /— ms/, "no dash is printed next to a unit");
  assert.match(silent.text, /TCP path: avg \d+\.\d ms/, "the measured TCP figures stay");
  console.log(`  silence     UDP query: no answer to the query, ${probes[1]} unanswered probes`);

  // Nothing listens on this port: no handshake completes, so the TCP row must say why rather
  // than print a figure, and no dash may stand where a unit would follow.
  const deadPort = await freePort();
  const refused = await runGuiLive(`127.0.0.1:${deadPort}`, "no-handshake", "no-handshake");
  assert.ok(refused.rows.length >= 2, `the grid has sample rows: ${JSON.stringify(refused.rows)}`);
  assert.match(refused.text, /TCP path: no handshake completed, \d+ refused/, `the panel names the refused handshakes: ${refused.text}`);
  assert.doesNotMatch(refused.text, /— ms/, "no dash is printed next to a unit");
  assert.ok(refused.rows.every((row) => !/^\d+\.\d$/.test(row.tcp)), `no row invents a figure: ${JSON.stringify(refused.rows)}`);
  assert.ok(refused.rows.every((row) => row.tcp === "refused"), `the rows name the state they saw: ${JSON.stringify(refused.rows)}`);
  console.log(`  no tcp      ${refused.text.match(/TCP path: [^\r\n]+/)[0]}`);

  // The Find UDP server button, clicked at the minimum window size, where its old place at
  // x=806 sat outside the page. A real mouse click at the control's screen centre must reach
  // start({ findUdp: true }), show the documented sentence, and leave nothing running.
  const clicked = await runGuiLive("", "click", "click");
  const b960 = clicked.checks["bounds-960"];
  const b820 = clicked.checks["bounds-820"];
  assert.ok(b960?.ok, `the finder is inside the page at 960 px: ${JSON.stringify(b960)}`);
  assert.ok(b820?.ok, `the finder is inside the page at 820 px: ${JSON.stringify(b820)}`);
  assert.ok(clicked.checks["udp-click"]?.ok, `the click reached the finder: ${JSON.stringify(clicked.checks["udp-click"])}`);
  assert.match(clicked.checks["udp-click"].detail, /administrator rights/, "the documented sentence is shown");
  assert.ok(clicked.checks["udp-reason"]?.ok, `the session answered start({findUdp:true}): ${JSON.stringify(clicked.checks["udp-reason"])}`);
  assert.ok(clicked.checks["udp-idle"]?.ok, `the tab stayed idle: ${JSON.stringify(clicked.checks["udp-idle"])}`);
  console.log(`  bounds 960  ${b960.detail}`);
  console.log(`  bounds 820  ${b820.detail}`);
  console.log(`  click       ${clicked.checks["udp-click"].detail}`);

  console.log("\nall GUI live checks passed");
} finally {
  await new Promise((resolve) => tcp.close(resolve));
  await new Promise((resolve) => udp.close(resolve));
  await new Promise((resolve) => silentTcp.close(resolve));
  await new Promise((resolve) => silentUdp.close(resolve));
  for (let i = 0; i < 20; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// The finder was refused before any trace could start: nothing may be left on the machine.
{
  const sessions = execFileSync("logman", ["query", "-ets"], { encoding: "utf8" });
  assert.doesNotMatch(sessions, /PingLabUdpWatch/, "no capture session is left behind");
  const files = readdirSync(tmpdir()).filter((name) => name.startsWith("pinglab-udp-") && name.endsWith(".etl"));
  assert.deepEqual(files, [], `no capture file is left behind: ${files.join(", ")}`);
}
