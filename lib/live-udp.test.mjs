/**
 * Finding the server of a UDP-only match.
 *
 * The capture itself needs an administrator prompt, which no test can click, so `run` is
 * injected: the script text, the parse, the ranking and all four answers are checked here, and
 * the shape of the capture answer matches the one the real script assigns (measured on this
 * machine: event 42 of Microsoft-Windows-Kernel-Network, with the ports byte-swapped).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MIN_DATAGRAMS,
  MIN_SUSTAINED_MS,
  UDP_CAPTURE_CANCELLED,
  UDP_CAPTURE_EMPTY,
  UDP_CAPTURE_REFUSED,
  udpCaptureScript,
  udpServers,
  parseUdpPeers,
  rankUdpPeers,
} from "./live-udp.mjs";
import { createLiveSession } from "./live-session.mjs";

console.log("udp capture");

/* 1. The script asks for the provider Windows exposes UDP peers through, for a bounded time. */
{
  const script = udpCaptureScript(10);
  assert.match(script, /Microsoft-Windows-Kernel-Network/, "the kernel network provider is named");
  assert.match(script, /logman create trace/, "the trace is started with logman");
  assert.match(script, /Start-Sleep -Seconds 10/, "the window is the one that was asked for");
  assert.match(script, /logman stop/, "and the trace is always stopped");
  assert.match(script, /-band 255/, "the byte-swapped port is turned back (53 arrived as 13568)");
  assert.match(script, /\$e\.Id -ne 42 -and \$e\.Id -ne 58/, "an IPv4 send and an IPv6 send are both read");
  assert.match(script, /IPAddress\]::new\(\[byte\[\]\]\$p\[2\]\.Value\)/, "the IPv6 address is decoded from its 16 bytes");
  assert.match(script, /'\{0\}\|\{1\}\|\{2\}' -f \$pname, \$dip, \$port/, "the key is the process and the destination");
  assert.match(script, /first = \$at; last = \$at/, "each flow keeps its first and last send");
  assert.equal(udpCaptureScript(999).includes("Start-Sleep -Seconds 30"), true, "the window is bounded");
  console.log("  script      kernel provider, IPv4 + IPv6 sends, per-process flows, 10 s window");
}

/* 1b. The IPv6 decoder itself: the same call the script makes turns the manifest's 16 bytes
 * into an address. This runs the real PowerShell, so the field type is exercised, not assumed. */
{
  const bytes = "0x20,0x01,0x0d,0xb8,0,0,0,0,0,0,0,0,0,0,0,1";
  const v6 = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-Command", `[System.Net.IPAddress]::new([byte[]](${bytes})).ToString()`],
    { encoding: "utf8" },
  ).trim();
  assert.equal(v6, "2001:db8::1", `the IPv6 bytes decode to their address (got ${v6})`);
  console.log("  ipv6        16 manifest bytes decode to 2001:db8::1 in PowerShell");
}

/* 2. A parse keeps public IPv4 and IPv6 peers with a real port, drops local addresses, and
 * measures each flow's span. The script keys by process and destination, so two processes
 * writing to one address stay two rows here. */
{
  const peers = parseUdpPeers({
    ok: true,
    peers: [
      { host: "203.0.113.9", port: 27015, process: "cs2", datagrams: 430, first: 1000, last: 9000 },
      { host: "203.0.113.9", port: 27015, process: "valorant", datagrams: 30, first: 1000, last: 4000 },
      { host: "127.0.0.1", port: 27015, process: "cs2", datagrams: 9, first: 1, last: 5 },
      { host: "2001:db8::1", port: 27015, process: "cs2", datagrams: 90, first: 1000, last: 5000 },
      { host: "fe80::1", port: 27015, process: "cs2", datagrams: 90, first: 1, last: 2 },
      { host: "::1", port: 27015, process: "cs2", datagrams: 9, first: 1, last: 2 },
      { host: "not-an-ip", port: 27015, process: "cs2", datagrams: 9, first: 1, last: 2 },
      { host: "203.0.113.9", port: 0, process: "cs2", datagrams: 9, first: 1, last: 2 },
    ],
  });
  const v4 = peers.find((peer) => peer.process === "cs2" && peer.host === "203.0.113.9");
  assert.equal(peers.length, 3, `two IPv4 flows of different processes and one IPv6 flow: ${JSON.stringify(peers)}`);
  assert.equal(v4.port, 27015);
  assert.equal(v4.datagrams, 430, "one process's flow keeps its own datagram count");
  assert.equal(v4.spanMs, 8000, "the span runs from the first send to the last");
  assert.ok(peers.some((peer) => peer.process === "valorant" && peer.host === "203.0.113.9"), "the second process to the same address is its own flow");
  assert.ok(peers.some((peer) => peer.host === "2001:db8::1"), "a public IPv6 peer is kept");
  console.log("  parse       IPv4 and IPv6 kept, local addresses dropped, per-process flows and spans");
}

/* 3. Only a game's sustained stream is a probable match: a known title, enough datagrams over
 * enough time, no service port, and the highest rate first. */
{
  const ranked = rankUdpPeers([
    { host: "203.0.113.9", port: 27015, process: "cs2", datagrams: 120, spanMs: 1000 },
    { host: "203.0.113.10", port: 27016, process: "CS2", datagrams: 400, spanMs: 2000 },
    { host: "203.0.113.11", port: 53, process: "cs2", datagrams: 2, spanMs: 1000 },
    { host: "203.0.113.12", port: 443, process: "chrome", datagrams: 900, spanMs: 5000 },
    { host: "203.0.113.13", port: 51820, process: "wireguard", datagrams: 800, spanMs: 5000 },
    { host: "203.0.113.14", port: 443, process: "cs2", datagrams: 900, spanMs: 3000 },
    { host: "203.0.113.15", port: 27017, process: "cs2", datagrams: 30, spanMs: 200 },
  ]);
  assert.equal(ranked.length, 2, `two game streams: ${JSON.stringify(ranked)}`);
  assert.equal(ranked[0].host, "203.0.113.10", "the higher sustained rate first, and the name matches case-insensitively");
  assert.equal(ranked[0].rate, 200, "400 datagrams over 2 s is 200 per second");
  assert.equal(ranked[0].connections, 400, "the datagram count becomes the connection count the watch names");
  assert.equal(ranked[0].ip, "203.0.113.10", "the flow's address is the one the watch and counters use");
  assert.equal(ranked[0].probable, true, "a captured flow is probable, not verified");
  assert.equal(ranked[0].unverified, undefined, "and is not labelled as the TCP guess");
  assert.ok(ranked.every((peer) => peer.port !== 53), `a lookup is not a match server (min ${MIN_DATAGRAMS})`);
  assert.ok(ranked.every((peer) => peer.port !== 443), "a game's HTTPS-over-UDP traffic is not the match");
  assert.ok(ranked.every((peer) => peer.port !== 27017), `a ${MIN_SUSTAINED_MS} ms burst is not sustained traffic`);

  console.log("  rank        sustained rate first, service ports and bursts dropped");
}

/* 4. A closed prompt and an empty capture are different answers, each with its own sentence. */
{
  const cancelled = await udpServers({ run: async () => ({ ok: false, cancelled: true }) });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, "cancelled");
  assert.equal(cancelled.message, UDP_CAPTURE_CANCELLED, "the sentence says the prompt was closed");

  const refused = await udpServers({ run: async () => ({ ok: false, cancelled: false }) });
  assert.equal(refused.reason, "refused");
  assert.match(refused.message, /host:port/, "a refusal offers the way that needs no prompt");

  // The script's own access-denied answer (measured: exit -2147024891 without rights) is the
  // same refusal, not a raw HRESULT on screen.
  const denied = await udpServers({
    run: async () => ({ ok: true, data: { ok: false, message: "logman could not start the trace (exit -2147024891)" } }),
  });
  assert.equal(denied.reason, "refused");
  assert.equal(denied.message, UDP_CAPTURE_REFUSED, "an access-denied trace reads as a refusal");

  const empty = await udpServers({
    run: async () => ({ ok: true, data: { ok: true, seconds: 10, peers: [{ host: "203.0.113.9", port: 443, process: "chrome", datagrams: 900 }] } }),
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, "no-udp");
  assert.equal(empty.message, UDP_CAPTURE_EMPTY, "a capture with nothing from a game says so");
  console.log("  answers     cancelled, refused and empty each carry their own sentence");
}

/* 5. A capture with a game stream answers with that peer, ranked. */
{
  const found = await udpServers({
    run: async () => ({
      ok: true,
      data: {
        ok: true,
        seconds: 10,
        peers: [
          { host: "203.0.113.20", port: 27015, process: "cs2", datagrams: 64, pid: 40, first: 1000, last: 2000 },
          { host: "203.0.113.21", port: 27015, process: "cs2", datagrams: 512, pid: 40, first: 1000, last: 3000 },
        ],
      },
    }),
  });
  assert.equal(found.ok, true);
  assert.equal(found.seconds, 10);
  assert.equal(found.peers[0].host, "203.0.113.21", "the stream with the highest sustained rate is the target");
  assert.equal(found.peers[0].probable, true, "and it is probable, not verified");
  console.log("  found       the highest sustained game stream becomes a probable target");
}

/* 6. The session uses the capture only when asked, and then watches the peer it named. */
{
  const watched = [];
  const session = createLiveSession({
    detect: async () => [],
    udp: async () => ({
      ok: true,
      seconds: 10,
      peers: [{ host: "203.0.113.9", port: 27015, process: "cs2", connections: 430, datagrams: 430, configured: false, label: null }],
    }),
    watch: async (host, port, { onSample }) => {
      watched.push(`${host}:${port}`);
      onSample?.({ at: 1, tcpMs: 1.2, tcpState: "answered", udpMs: 1.1, udpState: "answered" });
      return { host, port, stopped: false };
    },
    counters: async () => null,
  });

  const started = await session.start({ findUdp: true, seconds: 5, intervalMs: 200 });
  assert.equal(started.ok, true, JSON.stringify(started.message));
  assert.equal(started.target.host, "203.0.113.9", "the captured peer is watched");
  assert.equal(started.target.port, 27015);
  assert.equal(started.target.process, "cs2", "and its process is named");
  assert.equal(started.target.probable, true, "a captured flow is probable, not confirmed");
  assert.match(started.status.targetNote, /^Probable match flow/, "with the engine's sentence on the status");
  await session.wait();
  assert.deepEqual(watched, ["203.0.113.9:27015"], "the watch measured the captured server, not something else");
  assert.equal(session.status().ticks, 1);
  console.log("  session     asked for: capture ran, the peer was watched");

  const plain = createLiveSession({ detect: async () => [], udp: async () => assert.fail("no capture without a request") });
  const refusedPlain = await plain.start({ seconds: 5 });
  assert.equal(refusedPlain.reason, "no-game", "a plain start keeps the old answer");
  await plain.wait();
  console.log("  session     not asked for: no capture, the same no-game sentence as before");
}

/* 7. The CLI's --udp flag, without elevation: the documented sentence, promptly, and the
 * machine as clean as it was. This is the real CLI path; only the connection table is a
 * fixture, so the branch is set by the test and never by this machine's own network activity. */
{
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "pinglab-udp-cli-"));
  const stubFor = (rows) => {
    const file = join(dir, `ps-${rows.length}.mjs`);
    writeFileSync(
      file,
      `export async function ps() {\n  return { ok: true, stdout: ${JSON.stringify(JSON.stringify(rows))}, stderr: "" };\n}\n`,
      "utf8",
    );
    return file;
  };
  const runCli = (stub) => {
    const before = Date.now();
    let out = "";
    let code = 0;
    try {
      out = execFileSync(process.execPath, [join(root, "pinglab.mjs"), "--live", "5", "--udp"], {
        cwd: root,
        env: { ...process.env, PINGLAB_DATA_DIR: dir, PINGLAB_PS_STUB: stub, PINGLAB_ELEVATION: "refuse" },
        encoding: "utf8",
        timeout: 60_000,
      });
    } catch (error) {
      code = error.status ?? 1;
      out = `${error.stdout || ""}${error.stderr || ""}`;
    }
    return { code, out, spent: Date.now() - before };
  };

  // 7a. An empty table: the capture is the only way to a target, so a refusal ends the run.
  const empty = runCli(stubFor([]));
  assert.equal(empty.code, 0, `the CLI exits cleanly:\n${empty.out.slice(-600)}`);
  assert.match(empty.out, /administrator rights/, `the CLI prints the documented sentence:\n${empty.out.slice(-600)}`);
  assert.doesNotMatch(empty.out, /Live measurement/, "a refused capture with no TCP candidate starts no watch");
  assert.ok(empty.spent < 30_000, `it returns promptly (${empty.spent} ms)`);

  // 7b. An unrelated TCP flow exists (a cs2 connection to TEST-NET). The capture must still
  // run: a game's TCP connection can be its store or login service. A CLI that skipped the
  // capture whenever a candidate existed would print no administrator sentence and fail here.
  const withTcp = runCli(stubFor([{ remote: "203.0.113.9", port: 27015, localPort: 50123, process: "cs2" }]));
  assert.equal(withTcp.code, 0, `the CLI exits cleanly:\n${withTcp.out.slice(-600)}`);
  assert.match(withTcp.out, /administrator rights/, "the capture ran even though a TCP flow existed");
  assert.match(withTcp.out, /Live measurement/, "and the TCP candidate was watched as the fallback");
  assert.match(withTcp.out, /Unverified target/, "with the unverified sentence, not a confirmed one");
  assert.ok(withTcp.spent < 40_000, `it returns promptly (${withTcp.spent} ms)`);

  const sessions = execFileSync("logman", ["query", "-ets"], { encoding: "utf8" });
  assert.doesNotMatch(sessions, /PingLabUdpWatch/, "no capture session is left behind");
  const files = readdirSync(tmpdir()).filter((name) => name.startsWith("pinglab-udp-") && name.endsWith(".etl"));
  assert.deepEqual(files, [], `no capture file is left behind: ${files.join(", ")}`);
  rmSync(dir, { recursive: true, force: true });
  console.log(
    `  cli         --live --udp: sentence in ${empty.spent} ms with an empty table, ${withTcp.spent} ms with a TCP flow; capture ran in both`,
  );
}

console.log("\nall UDP capture checks passed");
