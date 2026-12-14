/**
 * The live match measurement: server discovery, the continuous watch, region comparison and
 * the route hops.
 *
 * Everything that decides a number is a pure function and is tested with described input; the
 * watch itself is driven with injected probes so its loop, its jitter/spike/loss arithmetic and
 * its conditional-loss rule are deterministic. One short run against a real loopback TCP+UDP
 * server proves the default probes are wired into that loop.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compareRegions,
  counterDelta,
  liveQuery,
  liveServers,
  parseServerTable,
  readCounters,
  parseTrace,
  regionVerdict,
  routeJump,
  scheduleText,
  spikesOverTime,
  summarizeWatch,
  targetNote,
  tcpFailState,
  tcpSilenceText,
  udpSilenceText,
  watchServer,
} from "./live.mjs";

const near = (actual, expected, what) => assert.equal(actual, expected, `${what} (got ${actual})`);
const log = [];

/* 1. A spike is measured against the series' own median, so an average that hides it does not
      hide it here. Fewer than three samples claim nothing. */
{
  const samples = [
    { at: 1, ms: 24 },
    { at: 2, ms: 26 },
    { at: 3, ms: 30 },
    { at: 4, ms: 180 },
    { at: 5, ms: 28 },
    { at: 6, ms: 32 },
  ];
  const spike = spikesOverTime(samples);
  near(spike.count, 1, "one sample is 50 ms or more above the median");
  near(spike.baselineMs, 30, "the baseline is the median, not the average");
  near(spike.worstMs, 180, "the worst spike is kept");
  near(spike.worstAt, 4, "and when it happened");
  near(spikesOverTime(samples, { thresholdMs: 200 }).count, 0, "a higher threshold finds nothing");
  const avg = samples.reduce((a, s) => a + s.ms, 0) / samples.length;
  near(Math.round(avg), 53, "the average is only 53 ms, which is why the spike must be reported apart");
  near(spikesOverTime([{ at: 1, ms: 200 }]).count, 0, "one sample cannot establish a baseline");
  log.push("spikes      180 ms sample found against a 30 ms median (average 53 ms hides it)");
}

/* 2. Conditional loss over a watch counts only misses after the first reply, exactly like one
      UDP series; jitter is the mean difference between consecutive samples. */
{
  const samples = [
    { at: 1000, tcpMs: 20, udpMs: 22, udpState: "answered" },
    { at: 2000, tcpMs: 22, udpMs: 24, udpState: "answered" },
    { at: 3000, tcpMs: 21, udpMs: null, udpState: "silent" },
    { at: 4000, tcpMs: 23, udpMs: null, udpState: "silent" },
    { at: 5000, tcpMs: null, udpMs: 25, udpState: "answered" },
  ];
  const summary = summarizeWatch(samples);
  near(summary.ticks, 5, "every tick is counted");
  near(summary.tcp.replies, 4, "four handshakes completed");
  near(summary.tcp.failureRate, 20, "one failed handshake out of five");
  near(summary.udp.replies, 3, "three replies");
  near(summary.udp.unanswered, 2, "two probes produced no reply");
  near(summary.udp.missesAfterReply, 2, "both misses came after the service had answered");
  near(summary.udp.loss, 50, "conditional loss is 2 of the 2 other replies + 2 misses");
  near(summary.udp.jitter, 1.5, "jitter is consecutive, not spread");
  near(summary.spikes.udp.count, 0, "no UDP sample was a spike");

  const early = summarizeWatch([
    { at: 1, tcpMs: 20, udpMs: null, udpState: "silent" },
    { at: 2, tcpMs: 20, udpMs: null, udpState: "silent" },
    { at: 3, tcpMs: 20, udpMs: 30, udpState: "answered" },
  ]);
  near(early.udp.loss, 0, "silence before the first reply is not conditional loss");
  near(early.udp.unanswered, 2, "but it is still unanswered");

  const refused = summarizeWatch([
    { at: 1, tcpMs: null, tcpState: "refused", udpMs: null, udpState: "closed" },
    { at: 2, tcpMs: null, tcpState: "refused", udpMs: null, udpState: "closed" },
    { at: 3, tcpMs: 21, tcpState: "answered", udpMs: 23, udpState: "answered" },
  ]);
  near(refused.tcp.refused, 2, "refused handshakes are counted apart");
  near(refused.tcp.sent, 1, "and are not probes that could lose a packet");
  near(refused.tcp.failureRate, 0, "so no handshake failure is claimed for them");
  near(refused.udp.closed, 2, "a closed UDP port is the host answering, kept apart too");
  near(refused.udp.unanswered, 0, "and not retold as silence");
  near(refused.udp.loss, 0, "nor as loss");
  log.push("watch       conditional loss 50% after answers; early silence unanswered; refusal/closed are not loss");
}

/* 3. The connection table: system and browser processes are not a match server, a configured
      server is named, and a game holding several connections to one server counts once. */
{
  const rows = [
    { remote: "203.0.113.9", port: 27015, process: "cs2" },
    { remote: "203.0.113.9", port: 27015, process: "cs2" },
    { remote: "203.0.113.9", port: 27015, process: "cs2" },
    { remote: "151.101.1.1", port: 443, process: "chrome" },
    { remote: "52.1.2.3", port: 443, process: "svchost" },
    { remote: "198.51.100.7", port: 27016, process: "valorant" },
    { remote: "104.21.72.155", port: 443, process: "bun" },
    { remote: "192.200.0.101", port: 443, process: "tailscaled" },
    { remote: "184.28.224.56", port: 443, process: "DSAService" },
  ];
  const found = parseServerTable(rows, {
    endpoints: [{ host: "tf2.example", port: 27016, label: "TF2 - configured", ip: "198.51.100.7" }],
  });
  near(found.length, 2, "two game servers; a browser, a service, a runtime and a VPN daemon are not");
  near(found[0].host, "198.51.100.7", "the configured server is ranked first");
  near(found[0].configured, true, "and marked as the one the latency card measures");
  near(found[0].label, "TF2 - configured", "with its configured label");
  near(found[1].connections, 3, "three flows to the same server are one candidate");
  near(found[1].process, "cs2", "named by the process that holds them");
  near(found[1].ip, "203.0.113.9", "the row carries the address the route and counters use");
  near(found[1].unverified, true, "a TCP connection is labelled unverified");
  near(parseServerTable([{ remote: "127.0.0.1", port: 1, process: "cs2" }]).length, 0, "loopback is not a game server");
  near(
    parseServerTable([{ remote: "192.0.2.9", port: 443, process: "some-unknown-exe" }], {
      endpoints: [{ host: "game.example", port: 443, ip: "192.0.2.9", label: "Configured" }],
    }).length,
    1,
    "an unknown process is accepted only when the server is one the user configured",
  );
  // The real path: runPsJson answers { ok, data }, and the discovery has to read that envelope.
  const discovered = await liveServers({ run: async () => ({ ok: true, data: rows }), endpoints: [] });
  near(discovered.length, 2, "the discovery reads the { ok, data } envelope, not the wrapper");
  near(discovered[0].process, "cs2", "and ranks by connection count");
  log.push("servers     one configured server first; three flows counted once; browser noise dropped");
}

/* 4. Route parsing: a star hop keeps its place without inventing a latency, and the jump is the
      largest hop-to-hop increase (German tracert output, as measured on this machine). */
{
  const output = `
Routenverfolgung zu 1.1.1.1 \u00fcber maximal 6 Hops

  1     2 ms    <1 ms     1 ms  10.232.26.245 
  2     *        *        *     Zeit\u00fcberschreitung der Anforderung.
  3    29 ms    37 ms    50 ms  172.19.169.193 
  4    28 ms    89 ms    55 ms  172.17.35.238 
  5    93 ms    27 ms    45 ms  172.19.177.62 
  6    24 ms    40 ms    42 ms  195.22.196.170 

Ablaufverfolgung beendet.`;
  const hops = parseTrace(output);
  near(hops.length, 6, "every hop line is parsed");
  near(hops[0].ip, "10.232.26.245", "the first hop's address");
  near(hops[0].min, 0.5, "<1 ms is not rounded up to 1");
  near(hops[1].ip, null, "a timed-out hop has no address");
  near(hops[1].ms.length, 0, "and no invented round trip");
  near(hops[2].avg, 38.7, "the third hop averages its three probes");
  const jump = routeJump(hops);
  near(jump.from, 3, "the biggest increase starts at hop 3");
  near(jump.to, 4, "and lands at hop 4");
  near(jump.addedMs, 18.6, "adding 18.6 ms to the path");
  near(parseTrace("no hops here").length, 0, "an error message is not a hop");
  log.push(`trace       ${hops.length} hops; biggest increase hop ${jump.from} -> ${jump.to} (+${jump.addedMs} ms)`);
}

/* 5. Region comparison ranks by measured handshake and names what the next region costs. */
{
  const region = (id, label, ms, fail = false) => ({ id, label, host: `${id}.example`, port: 443, ms, fail });
  const described = [region("eu", "EU central", 24), region("us", "US east", 96), region("ap", "Asia", null, true)];
  const result = await compareRegions(described, {
    count: 2,
    resolve: async (host) => (host.startsWith("ap") ? { ip: null, error: "ENOTFOUND" } : { ip: "192.0.2.1" }),
    ping: async () => ({ ms: 20 }),
  });
  // The injected ping answers the same for every resolved region; the ranks still have to be
  // stable and the unanswered one must sort last with an error, not with a figure.
  near(result.regions.length, 3, "all three regions are reported");
  near(result.regions[2].id, "ap", "the unresolved anchor ranks last");
  near(result.regions[2].avg, null, "and carries no latency figure");
  assert.match(result.regions[2].error, /DNS lookup failed/, "it says why");
  near(result.best.id, "eu", "the first measured region is the best at equal figures");
  assert.match(regionVerdict(result), /route anchors in each region, not the game's own match servers/);
  log.push("regions     unresolved anchor ranks last with no figure; verdict names the anchors' role");
}

/* 6. The watch loop itself, with described probes: the defaults are replaced, so this pins the
      loop, the sample shape and the summary without a network. */
{
  let tick = 0;
  const tcpMs = [24, 210, 26];
  const udp = [
    { avg: 26, state: "answered" },
    { avg: null, state: "silent" },
    { avg: 31, state: "answered" },
  ];
  const result = await watchServer("127.0.0.1", 27015, {
    seconds: 0.6,
    intervalMs: 200,
    tcp: async () => ({ ms: tcpMs[tick] }),
    udp: async () => {
      const row = udp[tick];
      tick += 1;
      return row;
    },
    counters: async () => ({ receivedDiscarded: 1, outboundDiscarded: 2, receivedErrors: 0, outboundErrors: 0 }),
    wait: async () => {},
  });
  near(result.ticks, 3, "three ticks for 0.6 s at 200 ms");
  near(result.tcp.replies, 3, "every described handshake is kept");
  near(result.udp.replies, 2, "two probes were answered");
  near(result.udp.unanswered, 1, "one was not");
  near(result.udp.loss, 50, "the miss after the reply is conditional loss");
  near(result.schedule.late, 0, "with the wait injected every tick met its schedule");
  near(result.spikes.tcp.count, 1, "the 210 ms handshake is a spike over the 26 ms median");
  near(result.local.outboundDiscarded, 0, "unchanged counters produce a zero delta");
  log.push("loop        three ticks, one unanswered probe, one 210 ms spike");
}

/* 7. One short real run: a loopback server that answers TCP and echoes UDP on the same port,
      so the default probes (tcpPing and probeUdp) are proven to be wired into the watch. */
{
  const udpSocket = dgram.createSocket("udp4");
  await new Promise((resolve) => udpSocket.bind(0, "127.0.0.1", resolve));
  const port = udpSocket.address().port;
  udpSocket.on("message", (message, from) => udpSocket.send(message, from.port, from.address));
  const tcpServer = net.createServer((socket) => socket.end());
  await new Promise((resolve) => tcpServer.listen(port, "127.0.0.1", resolve));
  try {
    const result = await watchServer("127.0.0.1", port, {
      seconds: 0.5,
      intervalMs: 200,
      protocol: "echo",
      timeoutMs: 300,
      counters: async () => null,
    });
    assert.ok(result.ticks >= 2, `the loop ran (${result.ticks} ticks)`);
    near(result.tcp.replies, result.ticks, "every real handshake to the loopback server completed");
    near(result.udp.replies, result.ticks, "every real echo came back");
    near(result.udp.unanswered, 0, "so nothing is unanswered");
    near(result.local, null, "no counters means no claim about them");
    log.push(`real run    ${result.ticks} ticks, tcp ${result.tcp.avg} ms, udp ${result.udp.avg} ms, no loss`);
  } finally {
    await new Promise((resolve) => tcpServer.close(resolve));
    await new Promise((resolve) => udpSocket.close(resolve));
  }
}

/* 8. Counter deltas never go negative (an adapter reset is not a gain), and the counters are
      read out of the same { ok, data } envelope the rest of the PowerShell bridge uses. */
{
  near(
    counterDelta(
      { receivedDiscarded: 5, outboundDiscarded: 5, receivedErrors: 0, outboundErrors: 0 },
      { receivedDiscarded: 2, outboundDiscarded: 7, receivedErrors: 0, outboundErrors: 1 },
    ).receivedDiscarded,
    0,
    "a reset counter is clamped",
  );
  near(counterDelta(null, {}), null, "an unreadable window makes no claim");
  const counters = await readCounters({
    ip: "203.0.113.9",
    run: async () => ({
      ok: true,
      data: [{ adapter: "WLAN", receivedDiscarded: 4, outboundDiscarded: 5, receivedErrors: 0, outboundErrors: 1 }],
    }),
  });
  near(counters.receivedDiscarded, 4, "the counters are read out of the { ok, data } envelope");
  log.push("counters    deltas are clamped at zero; the read unwraps { ok, data }");
}

/* 12a. A game's own query is used where PingLab speaks it; a match protocol it cannot ask
       gets no datagram at all, so no echo is sent to a server that would ignore it. */
{
  near(liveQuery("cs2"), "a2s", "Counter-Strike 2 answers A2S_INFO on its game port");
  near(liveQuery("CSGO"), "a2s", "and the lookup is case-insensitive");
  near(liveQuery("minecraft"), "minecraft", "Bedrock answers RakNet's ping on its game port");
  near(liveQuery("valorant"), null, "Valorant's match protocol has no query PingLab can send");
  const noQuery = summarizeWatch([
    { at: 1, tcpMs: 20, tcpState: "answered", udpMs: null, udpState: "none" },
    { at: 2, tcpMs: 21, tcpState: "answered", udpMs: null, udpState: "none" },
  ]);
  near(noQuery.udp.queries, 0, "no query was sent");
  near(noQuery.udp.unanswered, 0, "a skipped probe is not an unanswered one");
  near(noQuery.udp.loss, null, "and there is no loss denominator");
  near(noQuery.tcp.failureRate, 0, "the handshake figures stay");
  assert.match(udpSilenceText(noQuery.udp), /no query for this game's match protocol/, "the line says why");
  log.push(`query       cs2 -> a2s, minecraft -> RakNet, valorant -> none; "${udpSilenceText(noQuery.udp)}"`);
}

/* 12b. The schedule is fixed from one start: a slow handshake does not shift the next tick
       silently, it is counted and reported. */
{
  const slow = await watchServer("127.0.0.1", 27015, {
    seconds: 0.3,
    intervalMs: 100,
    tcp: async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { ms: 250 };
    },
    udp: async () => ({ avg: null, state: "timeout" }),
    counters: async () => null,
    wait: async () => {},
  });
  near(slow.ticks, 2, "two ticks for 0.3 s at 100 ms");
  near(slow.schedule.late, 1, "the tick after the 250 ms probe is one whole interval late");
  assert.match(scheduleText(slow.schedule), /1 tick started at least one interval late; mean gap \d+(\.\d)? ms for an interval of 100 ms/);
  log.push(`schedule    ${scheduleText(slow.schedule)}`);
}

/* 12c. The counters belong to the adapter on the route, not to the sum of every card. */
{
  const seen = [];
  const counters = await readCounters({
    ip: "203.0.113.9",
    run: async (script) => {
      seen.push(script);
      return {
        ok: true,
        data: [
          {
            adapter: "WLAN",
            receivedDiscarded: 7,
            outboundDiscarded: 0,
            receivedErrors: 0,
            outboundErrors: 0,
          },
        ],
      };
    },
  });
  assert.match(seen[0], /Find-NetRoute -RemoteIPAddress '203\.0\.113\.9'/, "the route to the server names the interface");
  assert.match(seen[0], /\$all \| Where-Object \{ \[string\]\$_\.Name -eq \$alias \}/, "only that adapter is read");
  assert.equal(counters.adapter, "WLAN", "and the answer names it");
  const delta = counterDelta(
    { adapter: "WLAN", receivedDiscarded: 7, outboundDiscarded: 0, receivedErrors: 0, outboundErrors: 0 },
    { adapter: "WLAN", receivedDiscarded: 9, outboundDiscarded: 0, receivedErrors: 0, outboundErrors: 0 },
  );
  assert.equal(delta.adapter, "WLAN", "the delta keeps the adapter's name");
  assert.equal(delta.receivedDiscarded, 2);
  const noAddress = await readCounters({ run: async () => assert.fail("no address, no read") });
  assert.equal(noAddress, null, "without an address there is no counter read");

  // An IPv6 target gets the same route lookup: refusing it would sum every card again.
  const v6 = await readCounters({
    ip: "2001:db8::7",
    run: async (script) => {
      seen.push(script);
      return {
        ok: true,
        data: [
          {
            adapter: "Ethernet",
            receivedDiscarded: 1,
            outboundDiscarded: 0,
            receivedErrors: 0,
            outboundErrors: 0,
          },
        ],
      };
    },
  });
  assert.match(seen[1], /Find-NetRoute -RemoteIPAddress '2001:db8::7'/, "an IPv6 target names its own interface");
  assert.equal(v6.adapter, "Ethernet", "and only that adapter is read");

  // A target whose adapter cannot be named reports nothing. Summing every card here is the
  // attribution error this read exists to avoid, so there is no figure to misread.
  const unrouted = await readCounters({
    ip: "2001:db8::7",
    run: async () => ({ ok: true, data: [{ adapter: null, receivedDiscarded: 9 }] }),
  });
  assert.equal(unrouted, null, "an unknown route adapter gives no summed figure");
  assert.equal(
    counterDelta(
      { adapter: "WLAN", receivedDiscarded: 1, outboundDiscarded: 0, receivedErrors: 0, outboundErrors: 0 },
      { adapter: "Ethernet", receivedDiscarded: 9, outboundDiscarded: 0, receivedErrors: 0, outboundErrors: 0 },
    ),
    null,
    "a route that changed adapter reports no delta",
  );
  log.push("counters    route -> adapter -> that card only; IPv6 too; no silent sum, no cross-adapter delta");
}

/* 12. A watch where no handshake completed: refused and unanswered are different facts and are
      counted apart, so the row has a sentence to print instead of a dash beside "ms". */
{
  const sum = summarizeWatch([
    { at: 1, tcpState: "silent", udpState: "timeout" },
    { at: 2, tcpState: "refused", udpState: "timeout" },
    { at: 3, tcpState: "silent", udpState: "closed" },
    { at: 4, tcpState: "refused", udpState: "timeout" },
  ]);
  near(sum.tcp.replies, 0, "no handshake completed");
  near(sum.tcp.refused, 2, "two were refused");
  near(sum.tcp.unanswered, 2, "two went unanswered");
  near(sum.tcp.avg, null, "so there is no average to print");
  near(tcpSilenceText(sum.tcp), "no handshake completed, 2 refused, 2 unanswered", "both counts are named");
  log.push(`tcp silent  ${tcpSilenceText(sum.tcp)}`);
}

/* 12d. A refused handshake is the host answering, no service on that port. A reset, a timeout
 * and an unreachable host are different failures: each keeps its own name in the sample and
 * stays in the failure-rate denominator. */
{
  near(tcpFailState("connect ECONNREFUSED 203.0.113.9:27015"), "refused", "ECONNREFUSED is a refusal");
  near(tcpFailState("read ECONNRESET"), "reset", "a reset is not a refusal");
  near(tcpFailState("connect ECONNABORTED"), "reset", "an abort is not a refusal");
  near(tcpFailState("connect ETIMEDOUT"), "timeout", "a timeout is not a refusal");
  near(tcpFailState("connect EHOSTUNREACH 203.0.113.9:27015"), "unreachable", "an unreachable host is not a refusal");
  near(tcpFailState(""), "silent", "no error text is silence");

  const sum = summarizeWatch([
    { at: 1, tcpState: "reset", udpState: "timeout" },
    { at: 2, tcpState: "timeout", udpState: "timeout" },
    { at: 3, tcpState: "unreachable", udpState: "timeout" },
    { at: 4, tcpState: "refused", udpState: "closed" },
  ]);
  near(sum.tcp.refused, 1, "only the refusal is counted apart");
  near(sum.tcp.reset, 1, "the reset keeps its own count");
  near(sum.tcp.sent, 3, "the reset, timeout and unreachable handshakes are failed probes");
  near(sum.tcp.failureRate, 100, "and all three are in the failure rate");
  near(
    tcpSilenceText(sum.tcp),
    "no handshake completed, 1 refused, 1 reset, 3 unanswered",
    "the sentence names each kind and does not call a reset a refusal",
  );
  log.push(`tcp classify ${tcpSilenceText(sum.tcp)}`);
}

/* 12e. The one sentence every surface prints for a probable capture never calls it confirmed,
 * and a TCP-only or pinned target keeps its own wording. */
{
  const note = targetNote({ host: "203.0.113.20", port: 27015, process: "cs2", probable: true });
  assert.match(note, /^Probable match flow/, "a captured flow is probable");
  assert.match(note, /Voice chat, telemetry, relay and matchmaking/, "the other UDP services are named");
  assert.match(note, /may not be the match server/, "and the limit is stated");
  assert.doesNotMatch(note, /verified/, "the word verified is never used for it");
  assert.match(targetNote({ process: "cs2", unverified: true }), /^Unverified target/, "a TCP-only target keeps its sentence");
  assert.equal(targetNote({ process: "cs2" }), null, "a pinned target carries no warning");
  log.push("probable    one sentence says probable, not verified; TCP and pinned targets keep theirs");
}

/* 13. The CLI prints the unverified sentence before any figure. A stub PowerShell answers the
      TCP table with one cs2 flow to a TEST-NET address, so the real CLI path runs: detection,
      the real watch, and the words a reader gets. */
{
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "pinglab-live-cli-"));
  const stub = join(dir, "ps-unverified.mjs");
  writeFileSync(
    stub,
    `export async function ps(script) {
  if (/Get-NetTCPConnection/.test(String(script))) {
    return { ok: true, stdout: JSON.stringify([{ remote: "203.0.113.9", port: 27015, localPort: 50123, process: "cs2" }]), stderr: "" };
  }
  return { ok: true, stdout: "", stderr: "" };
}
`,
    "utf8",
  );
  let out = "";
  let code = 0;
  try {
    out = execFileSync(process.execPath, [join(root, "pinglab.mjs"), "--live", "5"], {
      cwd: root,
      env: {
        ...process.env,
        PINGLAB_DATA_DIR: dir,
        PINGLAB_PS_STUB: stub,
        PINGLAB_ELEVATION: "refuse",
        PINGLAB_UPDATE_URL: "http://127.0.0.1:9/releases/latest",
      },
      encoding: "utf8",
      timeout: 90_000,
    });
  } catch (error) {
    code = error.status ?? 1;
    out = `${error.stdout || ""}${error.stderr || ""}`;
  }
  rmSync(dir, { recursive: true, force: true });
  assert.equal(code, 0, `the CLI exits cleanly:\n${out.slice(-800)}`);
  assert.match(out, /Unverified target/, `the CLI labels the target: ${out.slice(0, 500)}`);
  assert.match(out, /login, store or/, "and names what it may be");
  assert.match(out, /telemetry service, not the game's match server/, "with the kind of service and what it is not");
  assert.match(out, /nothing about the game's own match traffic is measured/, "and what is not measured");
  assert.doesNotMatch(out, /verified match server/, "it never claims the match server");
  log.push("cli         a TCP-only detection prints the unverified sentence before the figures");
}

console.log("\nlive match measurement");
for (const line of log) console.log(`  ${line}`);
console.log("\nall live match checks passed");
