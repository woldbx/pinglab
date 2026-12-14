/**
 * The live session the terminal, the desktop window and the page share.
 *
 * The watch is proven against a real loopback server that answers TCP and echoes UDP on the
 * same port, so the samples come from the shipped probes. Stop, the no-game answer, the pinned
 * server, the region comparison and the route trace use injected runners where the point is
 * the state machine and the sentence, not the network.
 */
import assert from "node:assert/strict";

import { NO_GAME_TEXT } from "./live.mjs";
import { createLiveSession } from "./live-session.mjs";
import { listenPair } from "./loopback.mjs";

const log = [];

const counters = async () => ({
  receivedDiscarded: 0,
  outboundDiscarded: 0,
  receivedErrors: 0,
  outboundErrors: 0,
});

/* A loopback host that answers a TCP handshake and echoes UDP on the same port. */
const { udp, tcp, port } = await listenPair({ echo: true });

try {
  /* 1. A real watch: per-sample rows, a summary, a message, and it ends by itself. */
  {
    const session = createLiveSession({ counters });
    const started = await session.start({ host: "127.0.0.1", port, seconds: 1.2, intervalMs: 200 });
    assert.equal(started.ok, true, "the watch starts against the pinned server");
    assert.equal(started.status.running, true, "and reports itself running");
    assert.match(started.status.starting, /The watch is starting/, "the first second carries the shared sentence");
    const done = await session.wait();
    assert.equal(done.running, false, "a 1.2 s watch ends by itself");
    assert.ok(done.ticks >= 5, `it took samples (${done.ticks})`);
    assert.equal(done.summary.tcp.replies, done.ticks, "every real handshake completed");
    assert.equal(done.summary.udp.replies, done.ticks, "every real echo came back");
    assert.equal(done.summary.udp.unanswered, 0, "so nothing is unanswered");
    assert.ok(done.summary.tcp.avg > 0, "and a real latency was measured");
    assert.equal(done.samples.length, done.ticks, "the status carries the sample rows");
    assert.ok(done.local, "the adapter counters were read around the watch");
    assert.match(done.message, /watched for .* sample/, "the message says what was measured");
    log.push(`watch       ${done.ticks} real samples, tcp ${done.summary.tcp.avg} ms, udp ${done.summary.udp.avg} ms`);
  }

  /* 1b. A query nobody answers: no average exists, so the status carries the sentence that
   * replaces "avg — ms" on every surface instead of a dash. */
  {
    const { udp: silent, tcp: silentTcp, port: silentPort } = await listenPair({ echo: false });
    try {
      const session = createLiveSession({ counters });
      await session.start({ host: "127.0.0.1", port: silentPort, seconds: 5, intervalMs: 300 });
      const done = await session.wait();
      assert.equal(done.summary.udp.replies, 0, "the bound socket answered nothing");
      assert.ok(done.summary.udp.unanswered >= 2, `the queries stayed unanswered (${done.summary.udp.unanswered})`);
      assert.equal(done.summary.udp.avg, null, "so there is no average to print");
      assert.match(done.udpSilence, /^no answer to the query, \d+ unanswered probes$/, "the status carries the sentence");
      assert.doesNotMatch(done.udpSilence, /ms|—/, "with no figure and no dash in it");
      log.push(`silence     ${done.summary.udp.unanswered} unanswered: "${done.udpSilence}"`);
    } finally {
      await new Promise((r) => silentTcp.close(r));
      await new Promise((r) => silent.close(r));
    }
  }

  /* 2. Stop keeps what was measured instead of throwing the window away. */
  {
    const session = createLiveSession({ counters });
    await session.start({ host: "127.0.0.1", port, seconds: 600, intervalMs: 200 });
    const deadline = Date.now() + 5000;
    while (session.status().ticks < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const asked = await session.stop();
    assert.equal(asked.stopped, true, "stop reaches the running watch");
    assert.equal(asked.status.stopping, true, "and the status says it is stopping");
    const done = await session.wait();
    assert.equal(done.running, false, "the loop ends");
    assert.equal(done.stopped, true, "and is marked as stopped rather than finished");
    assert.ok(done.ticks >= 2, "the samples taken before the stop remain");
    assert.ok(done.ticks < 50, `it did not run the whole 600 s (${done.ticks} samples)`);
    assert.match(done.message, /^Stopped after \d+ sample/, "the message says it was stopped");
    assert.equal((await session.stop()).stopped, false, "stopping again is a no-op, not an error");
    log.push(`stop        ${done.ticks} samples kept; a second stop is a no-op`);
  }

  /* 3. No game: the honest sentence, no watch, nothing running. */
  {
    const session = createLiveSession({ detect: async () => [] });
    const started = await session.start({ seconds: 30 });
    assert.equal(started.ok, false, "no detected server means no watch");
    assert.equal(started.reason, "no-game", "the reason is named");
    assert.equal(started.message, NO_GAME_TEXT, "with the shared no-game sentence");
    assert.equal(started.status.running, false, "and nothing is left running");
    log.push("no game     refusal carries the shared sentence, nothing starts");
  }

  /* 3b. The watch picks the game's query, sends nothing when the game has none, and lets a
   * named protocol win. The watch itself is injected, so this is the choice, not the network. */
  {
    const asked = [];
    const session = createLiveSession({
      detect: async () => [
        { host: "203.0.113.9", port: 27015, process: "cs2", connections: 3, configured: false },
        { host: "203.0.113.10", port: 8080, process: "valorant", connections: 1, configured: false },
      ],
      watch: async (host, port, options) => {
        asked.push(options.protocol);
        return { host, port, stopped: false };
      },
      counters: async () => null,
    });
    await session.start({ seconds: 5 });
    await session.wait();
    assert.deepEqual(asked, ["a2s"], "a Source game is asked its own A2S query");
    assert.equal(session.status().target.protocol, "a2s", "and the choice is on the status");

    const silent = createLiveSession({
      detect: async () => [{ host: "203.0.113.10", port: 8080, process: "valorant", connections: 1, configured: false }],
      watch: async (host, port, options) => {
        asked.push(options.protocol);
        return { host, port, stopped: false };
      },
      counters: async () => null,
    });
    await silent.start({ seconds: 5 });
    await silent.wait();
    assert.equal(asked.at(-1), "none", "a game with no query gets no datagram, not an echo");

    const named = createLiveSession({
      detect: async () => [{ host: "203.0.113.10", port: 8080, process: "valorant", connections: 1, configured: false }],
      watch: async (host, port, options) => {
        asked.push(options.protocol);
        return { host, port, stopped: false };
      },
      counters: async () => null,
    });
    await named.start({ seconds: 5, protocol: "echo" });
    await named.wait();
    assert.equal(asked.at(-1), "echo", "a protocol the caller names wins over the default");
    log.push("protocol    cs2 -> a2s, valorant -> none, a named one wins");
  }

  /* 3c. A TCP-only detection is labelled unverified on the status, with the sentence the API,
   * CLI and window print. It is still watched, but never called the match server. */
  {
    const session = createLiveSession({
      detect: async () => [
        { host: "203.0.113.9", port: 27015, process: "cs2", connections: 3, configured: false, ip: "203.0.113.9" },
      ],
      watch: async (host, port) => ({ host, port, stopped: false }),
      counters: async () => null,
    });
    const started = await session.start({ seconds: 5 });
    await session.wait();
    const done = session.status();
    assert.equal(started.ok, true, "a TCP connection is still watched");
    assert.equal(done.target.unverified, true, "the target carries the one flag");
    assert.match(done.targetNote, /login, store or telemetry/, "the note names what it may be");
    assert.match(done.targetNote, /nothing about the game's own match traffic is measured/, "and what is not measured");
    log.push(`unverified  ${done.targetNote.slice(0, 60)}…`);
  }

  /* 3d. The capture beats the TCP guess: a same-process flow is preferred over a busier flow
   * of another game, and its own address drives the watch and the adapter counters. */
  {
    const seen = { watch: [], counters: [] };
    const session = createLiveSession({
      detect: async () => [
        { host: "203.0.113.9", port: 27015, process: "cs2", connections: 2, configured: false, ip: "203.0.113.9" },
      ],
      udp: async () => ({
        ok: true,
        seconds: 10,
        peers: [
          { host: "203.0.113.50", port: 28015, process: "rustclient", connections: 1200, datagrams: 1200, ip: "203.0.113.50" },
          { host: "198.51.100.7", port: 7777, process: "cs2", connections: 900, datagrams: 900, ip: "198.51.100.7" },
        ],
      }),
      watch: async (host, port, options) => {
        seen.watch.push(`${host}:${port}:${options.protocol}`);
        return { host, port, stopped: false };
      },
      counters: async (ip) => {
        seen.counters.push(ip);
        return null;
      },
    });
    const started = await session.start({ findUdp: true, seconds: 5 });
    await session.wait();
    const done = session.status();
    assert.equal(started.ok, true, JSON.stringify(started.message));
    assert.equal(started.target.host, "198.51.100.7", "the cs2 flow wins over the busier rust flow");
    assert.equal(started.target.port, 7777);
    assert.equal(done.target.probable, true, "a captured flow is probable, not confirmed");
    assert.equal(done.target.unverified, undefined, "and carries no TCP-only flag");
    assert.match(done.targetNote, /^Probable match flow/, "the note names what the capture saw");
    assert.match(done.targetNote, /Voice chat, telemetry, relay and matchmaking/, "and the other UDP services");
    assert.doesNotMatch(done.targetNote, /verified match server/, "it never calls the flow confirmed");
    assert.deepEqual(seen.watch, ["198.51.100.7:7777:a2s"], "the watch measured the captured flow");
    assert.deepEqual(seen.counters, ["198.51.100.7", "198.51.100.7"], "the counter read used that flow's address");
    log.push("captured    cs2 flow 198.51.100.7:7777 wins; watch and counters used its address");
  }

  /* 3d2. An IPv6 capture names an IPv6 flow: the watch and the counters use that address. */
  {
    const seen = { watch: [], counters: [] };
    const session = createLiveSession({
      detect: async () => [],
      udp: async () => ({
        ok: true,
        seconds: 10,
        peers: [
          {
            host: "2001:db8::7",
            port: 27015,
            process: "cs2",
            connections: 600,
            datagrams: 600,
            spanMs: 5000,
            rate: 120,
            probable: true,
            ip: "2001:db8::7",
          },
        ],
      }),
      watch: async (host, port) => {
        seen.watch.push(`${host}:${port}`);
        return { host, port, stopped: false };
      },
      counters: async (ip) => {
        seen.counters.push(ip);
        return null;
      },
    });
    const started = await session.start({ findUdp: true, seconds: 5 });
    await session.wait();
    assert.equal(started.ok, true, JSON.stringify(started.message));
    assert.equal(started.target.host, "2001:db8::7", "an IPv6 flow is watched");
    assert.deepEqual(seen.watch, ["2001:db8::7:27015"], "the IPv6 host and its port reach the watch");
    assert.deepEqual(seen.counters, ["2001:db8::7", "2001:db8::7"], "the counters use the IPv6 route's address");
    log.push("captured    IPv6 flow watched, counters read for its own address");
  }

  /* 3e. A refused capture with a TCP candidate keeps the watch, as unverified. */
  {
    const session = createLiveSession({
      detect: async () => [
        { host: "203.0.113.9", port: 27015, process: "cs2", connections: 1, configured: false, ip: "203.0.113.9" },
      ],
      udp: async () => ({ ok: false, reason: "refused", peers: [], message: "rights refused" }),
      watch: async (host, port) => ({ host, port, stopped: false }),
      counters: async () => null,
    });
    const started = await session.start({ findUdp: true, seconds: 5 });
    await session.wait();
    assert.equal(started.ok, true, "the TCP flow is still watched");
    assert.equal(started.target.unverified, true, "as an unverified target");
    assert.equal(session.status().reason, null, "a refused capture is not a failed watch");
    log.push("capture     refused with a TCP candidate: watched as unverified, not refused");
  }

  /* 4. The endpoint list may be async (the server re-reads config.json), and detect gets it. */
  {
    let seen = null;
    const session = createLiveSession({
      endpoints: async () => [
        { id: "g", host: "203.0.113.4", port: 27015, kind: "game" },
        { id: "d", host: "1.1.1.1", port: 53, kind: "dns" },
      ],
      detect: async ({ endpoints }) => {
        seen = endpoints;
        return [{ host: "203.0.113.4", port: 27015, process: "cs2", connections: 1, configured: true }];
      },
    });
    const began = await session.start({ seconds: 5 });
    assert.equal(began.ok, true, "an async endpoint source is supported");
    assert.equal(seen.length, 1, "detect receives only the game endpoints");
    assert.equal(seen[0].id, "g");
    await session.stop();
    await session.wait();
    log.push("endpoints   an async source is awaited and filtered to game endpoints");
  }

  /* 5. A bad pinned target is refused before anything is probed. */
  {
    const session = createLiveSession({ detect: async () => assert.fail("detect must not run for a pin") });
    const bad = await session.start({ host: "203.0.113.9", port: 0, seconds: 30 });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "bad-target");
    assert.match(bad.message, /port from 1 to 65535/);
    const pinned = await session.start({ host: "203.0.113.9", port: 27015, seconds: 5 });
    assert.equal(pinned.ok, true, "a pinned host:port does not consult the process table");
    await session.stop();
    await session.wait();
    log.push("pin         host:port is accepted without detection; port 0 is refused");
  }

  /* 5. A connection table that cannot be read is reported, not shown as \"no game\". */
  {
    const session = createLiveSession({
      detect: async () => {
        throw new Error("Get-NetTCPConnection is not available");
      },
    });
    const failed = await session.start({ seconds: 30 });
    assert.equal(failed.reason, "detect-failed");
    assert.match(failed.message, /could not be read/);
    assert.match(failed.message, /host:port/);
    log.push("detect      an unreadable table says so, with the manual fallback");
  }

  /* 6. Region comparison: the session keeps the ranking and the verdict for every surface. */
  {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const described = {
      regions: [
        { id: "eu", label: "EU central", host: "eu.example", avg: 24, p95: 30, jitter: 2, loss: 0 },
        { id: "us", label: "US east", host: "us.example", avg: 96, p95: 110, jitter: 3, loss: 0 },
      ],
      best: { id: "eu", label: "EU central", host: "eu.example", avg: 24 },
    };
    const session = createLiveSession({
      regions: async () => {
        await gate;
        return described;
      },
    });
    const first = session.runRegions();
    const second = await session.runRegions();
    assert.equal(second.busy, true, "a second press while one runs is refused, not queued");
    release();
    const answer = await first;
    assert.equal(answer.ok, true);
    assert.match(answer.regions.verdict, /EU central is closest at 24 ms; US east adds 72 ms/);
    assert.match(answer.regions.verdict, /route anchors in each region, not the game's own match servers/);
    assert.equal(session.status().regions.best.id, "eu", "the ranking stays available to the UI");
    log.push("regions     ranking kept; a second press while running is refused");
  }

  /* 7. Route trace: the watched server is the default target, and the sentence names the jump. */
  {
    const hops = [
      { hop: 1, ip: "10.0.0.1", ms: [1], avg: 1 },
      { hop: 2, ip: null, ms: [], avg: null },
      { hop: 3, ip: "172.19.1.1", ms: [38], avg: 38 },
      { hop: 4, ip: "172.17.1.1", ms: [56], avg: 56 },
    ];
    const asked = [];
    const session = createLiveSession({
      trace: async (host) => {
        asked.push(host);
        return { host, hops, jump: { hop: 4, from: 3, to: 4, addedMs: 18 }, reached: true };
      },
      counters,
    });
    await session.start({ host: "203.0.113.9", port: 27015, seconds: 600, intervalMs: 500 });
    const traced = await session.runTrace();
    await session.stop();
    await session.wait();
    assert.deepEqual(asked, ["203.0.113.9"], "the watched server is traced by default");
    assert.match(traced.message, /biggest increase is hop 3 → 4 \(\+18 ms\)/);
    assert.match(traced.message, /1 hop did not answer and carry no figure/);
    assert.equal(session.status().trace.jump.addedMs, 18, "the trace stays available to the UI");
    const bogus = await session.runTrace("not a host!");
    assert.equal(bogus.ok, false, "a malformed host is refused before tracert");
    log.push("trace       default target is the watched server; silent hop named; bad host refused");
  }
} finally {
  await new Promise((resolve) => tcp.close(resolve));
  await new Promise((resolve) => udp.close(resolve));
}

console.log("\nlive session");
for (const line of log) console.log(`  ${line}`);
console.log("\nall live session checks passed");
