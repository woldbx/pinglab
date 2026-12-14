/**
 * The live section over the real HTTP API, and the shipped page driving it.
 *
 * A loopback host answers TCP and echoes UDP on the same port, so every figure comes from the
 * shipped probes: the API starts a watch, reports running samples, stops it with the samples
 * kept, and traces a real route to loopback. Then `public/app.js` is loaded into a small DOM
 * against the same server and the Live card's own buttons are clicked.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { openPage } from "./dom-shim.mjs";
import { freePort, listenPair } from "./loopback.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP = ["core.js", "probe-view.js", "fixes-view.js", "bench-view.js", "live-view.js", "app.js"]
  .map((name) => readFileSync(join(ROOT, "public", name), "utf8"))
  .join("\n");
const HTML = readFileSync(join(ROOT, "public", "index.html"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

function request(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { Origin: `http://127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.setTimeout(120_000, () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const dir = mkdtempSync(join(tmpdir(), "pinglab-live-api-"));
writeFileSync(join(dir, "config.json"), JSON.stringify({ endpoints: [] }), "utf8");

// One loopback host that answers a TCP handshake and echoes UDP on the same port.
const { udp, tcp, port: targetPort } = await listenPair({ echo: true });

const port = await freePort();
const child = spawn(process.execPath, [join(ROOT, "server.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    PINGLAB_DATA_DIR: dir,
    PINGLAB_PS_STUB: join(ROOT, "lib", "ps-fake.mjs"),
    PINGLAB_UPDATE_URL: "http://127.0.0.1:9/releases/latest",
    // The UDP finder needs a prompt; the page is tested on the refusal it gets without one.
    PINGLAB_ELEVATION: "refuse",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (b) => (log += b));
child.stderr.on("data", (b) => (log += b));

let token = "";
const origin = `http://127.0.0.1:${port}`;
try {
  let page;
  await until(async () => {
    try {
      page = await request(port, { path: "/" });
      return true;
    } catch (err) {
      if (err.code === "ECONNREFUSED" || err.code === "ECONNRESET") return false;
      throw err;
    }
  }, "the server to start", 25_000);
  token = page.text.match(/<meta name="pinglab-token" content="([^"]+)"/)?.[1];
  assert.ok(token, "the page carries the token");

  const api = async (path, body) => {
    const res = await request(port, {
      method: body ? "POST" : "GET",
      path,
      headers: {
        "Content-Type": "application/json",
        "X-PingLab-Token": token,
        Origin: origin,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: JSON.parse(res.text) };
  };

  console.log("live api");

  /* 1. Idle first: nothing runs until asked. */
  const idle = await api("/api/live/status");
  assert.equal(idle.status, 200);
  assert.equal(idle.body.live.running, false, "no watch before /start");
  assert.equal(idle.body.live.ticks, 0, "and no samples");

  /* 2. Start a pinned watch, read running samples, stop it and keep them. */
  const started = await api("/api/live/start", { host: "127.0.0.1", port: targetPort, seconds: 60 });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.ok, true, "the pinned watch starts");
  assert.equal(started.body.live.running, true, "and is running");
  assert.equal(started.body.live.target.host, "127.0.0.1");

  const live = await until(async () => {
    const r = await api("/api/live/status");
    return r.body.live.ticks >= 2 ? r.body.live : null;
  }, "two live samples");
  assert.ok(live.summary.tcp.avg > 0, `a real latency was measured (${live.summary.tcp.avg})`);
  assert.equal(live.summary.udp.replies, live.ticks, "every echo was answered");
  assert.ok(live.samples.every((s) => typeof s.at === "number"), "sample rows are timestamps");
  assert.equal(typeof live.caveat, "string", "the loss caveat travels with the answer");

  const stopped = await api("/api/live/stop", {});
  assert.equal(stopped.body.stopped, true, "stop reaches the watch");
  const after = await until(async () => {
    const r = await api("/api/live/status");
    return !r.body.live.running ? r.body.live : null;
  }, "the watch to end");
  assert.equal(after.stopped, true, "and is marked stopped");
  assert.ok(after.ticks >= 2, "with the samples kept");
  console.log(`  api         ${after.ticks} samples, tcp ${after.summary.tcp.avg} ms, udp ${after.summary.udp.avg} ms`);

  /* 3. A real route trace to loopback: hops and the jump sentence over HTTP. */
  const traced = await api("/api/live/trace", { host: "127.0.0.1" });
  assert.equal(traced.body.ok, true, JSON.stringify(traced.body));
  assert.ok(traced.body.trace.hops.length >= 1, "the loopback route has a hop");
  assert.match(traced.body.message, /127\.0\.0\.1/, "the sentence names the host");
  console.log(`  trace       ${traced.body.trace.hops.length} hop(s): ${traced.body.message}`);

  /* 4. Bad input is refused by the same rules as every other route. */
  const badPort = await api("/api/live/start", { host: "127.0.0.1", port: 0, seconds: 30 });
  assert.equal(badPort.status, 400, "port 0 is refused");
  assert.match(badPort.body.error, /port/);
  const orphanPort = await api("/api/live/start", { port: 27015 });
  assert.equal(orphanPort.status, 400, "a port without a host is refused");
  console.log("  input       port 0 and a port without a host are refused");

  /* 5. The shipped page: its own Start and Stop buttons drive the same session. */
  const first = await openPage({ source: APP, html: HTML, origin, token });
  const { dom, page: ui } = first;
  dom.el("liveHost").value = `127.0.0.1:${targetPort}`;
  dom.el("liveMinutes").value = "1";
  dom.el("liveStart").click();
  await until(async () => {
    const r = await api("/api/live/status");
    return r.body.live.running;
  }, "the page's Start to begin a watch");
  await sleep(2600);
  await ui.loadLive();
  const runningHtml = dom.el("liveBox").innerHTML;
  assert.match(runningHtml, /watching [\d.]+s of 60s/, "the card says it is watching");
  assert.match(runningHtml, /TCP path: avg \d+\.\d ms · p95 \d+\.\d ms · jitter \d+\.\d ms/, "with real TCP figures");
  assert.match(runningHtml, /UDP query: avg \d+\.\d ms/, "and real UDP figures");
  assert.match(runningHtml, /t\+\d+s/, "and per-sample rows");
  assert.match(runningHtml, /unanswered, not as packet loss/, "and the loss caveat");

  dom.el("liveStop").click();
  await until(async () => {
    const r = await api("/api/live/status");
    return !r.body.live.running;
  }, "the page's Stop to end the watch");
  await ui.loadLive();
  const stoppedHtml = dom.el("liveBox").innerHTML;
  assert.match(stoppedHtml, /stopped after \d+ samples/, "the card reports the stop");
  assert.match(stoppedHtml, /avg \d+\.\d ms/, "and keeps the figures");
  console.log("  page        Start/Stop from the shipped page: real figures, sample rows, stopped state");

  /* 6. A query nobody answers: the shipped card says so instead of printing "avg — ms". */
  {
    const { udp: silent, tcp: silentTcp, port: silentPort } = await listenPair({ echo: false });
    try {
      await api("/api/live/start", { host: "127.0.0.1", port: silentPort, seconds: 30 });
      await until(async () => {
        const r = await api("/api/live/status");
        return r.body.live.summary.udp.unanswered >= 2 ? r.body.live : null;
      }, "two unanswered UDP queries");
      await ui.loadLive();
      const html = dom.el("liveBox").innerHTML;
      assert.match(html, /UDP query: no answer to the query, \d+ unanswered probes/, "the card names the silence");
      assert.doesNotMatch(html, /— ms/, "and prints no dash next to a unit");
      await api("/api/live/stop", {});
      await until(async () => {
        const r = await api("/api/live/status");
        return !r.body.live.running ? true : null;
      }, "the silent watch to end");
      console.log("  page        a silent game query: the card says so, no dash beside ms");
    } finally {
      await new Promise((r) => silentTcp.close(r));
      await new Promise((r) => silent.close(r));
    }
  }

  /* 7. A port with no listener: no handshake completes, and the card says so instead of dashes. */
  {
    const closedPort = await freePort();
    const begun = await api("/api/live/start", { host: "127.0.0.1", port: closedPort, seconds: 30 });
    assert.equal(begun.body.ok, true, `the refused-target watch starts: ${JSON.stringify(begun.body)}`);
    await until(async () => {
      const r = await api("/api/live/status");
      return r.body.live.summary.tcp.refused >= 2 ? r.body.live : null;
    }, "two refused handshakes");
    await ui.loadLive();
    const html = dom.el("liveBox").innerHTML;
    assert.match(html, /TCP path: no handshake completed, \d+ refused/, "the card names the refused handshakes");
    assert.doesNotMatch(html, /TCP path: avg — ms/, "and prints no dash beside ms");
    await api("/api/live/stop", {});
    console.log("  page        a closed port: no handshake completed, counted as refused");
  }

  /* 9. Find UDP server without elevation: the engine's sentence, and nothing starts. */
  {
    // The watch from the section above is stopped but may still be finishing its last probe;
    // a start while one runs answers "already running" instead of asking for the capture.
    await until(async () => {
      const r = await api("/api/live/status");
      return !r.body.live.running ? true : null;
    }, "the closed-port watch to end");
    dom.el("liveFindUdp").click();
    await until(() => /administrator rights/.test(dom.el("liveMsg").textContent), "the finder's refusal sentence");
    assert.match(dom.el("liveBox").innerHTML, /administrator rights/, "the card carries the same sentence");
    const idle = await api("/api/live/status");
    assert.equal(idle.body.live.running, false, "a refused capture starts nothing");
    assert.equal(idle.body.live.reason, "refused", "and the reason is named");
    console.log("  page        Find UDP server without elevation: the sentence, nothing running");
  }

  /* 8. The first second: the page names the server in the same header a running watch shows. */
  {
    ui.renderLive({
      running: true,
      stopped: false,
      ticks: 0,
      startedAt: null,
      elapsedSeconds: 0,
      seconds: 300,
      target: { host: "203.0.113.9", port: 27015, process: "cs2" },
      starting: "The watch is starting: the first handshake and UDP query are on their way.",
      summary: null,
    });
    const html = dom.el("liveBox").innerHTML;
    assert.match(html, /<b>203\.0\.113\.9:27015<\/b> via cs2 · watching 0s of 300s/, "the header names the server before the first sample");
    assert.match(html, /The watch is starting: the first handshake and UDP query are on their way\./, "and the wording is unchanged");
    assert.doesNotMatch(html, /No game process/, "with no no-game sentence beside a named server");
    console.log("  page        the first second names host:port, then the starting sentence");
  }

  /* 10. A captured UDP flow is probable, not confirmed: the card names it, prints the
   * engine's sentence, and never borrows the TCP-only unverified label. */
  {
    ui.renderLive({
      running: true,
      stopped: false,
      ticks: 0,
      startedAt: null,
      elapsedSeconds: 0,
      seconds: 300,
      target: { host: "203.0.113.20", port: 27015, process: "cs2", probable: true },
      targetNote:
        "Probable match flow: the capture saw a sustained UDP stream from the cs2 process to this address. Voice chat, telemetry, relay and matchmaking also use UDP, so this may not be the match server. Enter the match server as host:port when you know it.",
      starting: "The watch is starting: the first handshake and UDP query are on their way.",
    });
    const html = dom.el("liveBox").innerHTML;
    assert.match(html, /probable match flow/, "the card marks the captured flow as probable");
    assert.match(html, /Voice chat, telemetry, relay and matchmaking/, "and carries the engine's sentence");
    assert.doesNotMatch(html, /unverified/, "and not the TCP-only label");
    console.log("  page        a captured flow is marked probable, with the engine's sentence");
  }
} finally {
  child.kill();
  await new Promise((resolve) => tcp.close(resolve));
  await new Promise((resolve) => udp.close(resolve));
  for (let i = 0; i < 20; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await sleep(100);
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

console.log("\nall live api checks passed\n");
