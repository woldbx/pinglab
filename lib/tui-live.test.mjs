/**
 * The terminal's Live view, drawn from a described session.
 *
 * `viewLive` is presentation only: it reads the shared session's status. Feeding it a status
 * with real-shaped figures proves the numbers, the spike sentence and the caveat reach the
 * screen; feeding it the no-game answer proves nothing invents a figure when there is nothing
 * to measure.
 */
import assert from "node:assert/strict";

import { NO_GAME_TEXT } from "./live.mjs";
import { vis } from "./tui-format.mjs";
import { createViews } from "./tui-views.mjs";

const plain = (lines) => lines.map((line) => vis(String(line))).join("\n");
const views = (status) =>
  createViews({
    ui: { udpMode: "quick" },
    refreshCore: async () => {},
    say: () => {},
    live: { status: () => status },
  });
const log = [];

const startedAt = Date.now() - 24_000;
const running = {
  running: true,
  stopping: false,
  stopped: false,
  reason: null,
  message: null,
  target: { host: "203.0.113.9", port: 27015, process: "cs2", pinned: false, configured: true },
  candidates: [],
  startedAt,
  seconds: 300,
  intervalMs: 1000,
  elapsedSeconds: 24,
  ticks: 24,
  summary: {
    ticks: 24,
    tcp: { sent: 24, probes: 24, refused: 0, replies: 24, avg: 24.3, p95: 31.2, jitter: 2.1, failureRate: 0 },
    udp: { sent: 24, replies: 23, closed: 0, unanswered: 1, avg: 26.7, p95: 34.0, jitter: 3.2, loss: 4.3, missesAfterReply: 1 },
    spikes: { tcp: { count: 0 }, udp: { count: 1 } },
  },
  spikes: { tcp: "none", udp: "1 over 50 ms above the 26 ms median (worst 88 ms at 12:00:01)" },
  sampling: "every tick started on schedule; mean gap 1000.4 ms for an interval of 1000 ms",
  local: { adapter: "WLAN", receivedDiscarded: 0, outboundDiscarded: 1, receivedErrors: 0, outboundErrors: 0 },
  samples: [
    { at: startedAt, tcpMs: 24.1, tcpState: "answered", udpMs: 26.2, udpState: "answered" },
    { at: startedAt + 1000, tcpMs: null, tcpState: "refused", udpMs: null, udpState: "closed" },
    { at: startedAt + 2000, tcpMs: 25.0, tcpState: "answered", udpMs: 88.0, udpState: "answered" },
  ],
  caveat: "A probe that was sent and never answered may have been dropped on the way out or on the way back; a client cannot tell which, so it is reported as unanswered, not as packet loss.",
  regions: {
    regions: [
      { label: "EU central", host: "eu.example", avg: 24.4, p95: 30, jitter: 2, loss: 0, error: null },
      { label: "US east", host: "us.example", avg: 96.1, p95: 120, jitter: 4, loss: 0, error: null },
    ],
    verdict: "EU central is closest at 24.4 ms; US east adds 71.7 ms. These are route anchors in each region, not the game's own match servers.",
  },
  trace: {
    host: "203.0.113.9",
    hops: [
      { hop: 1, ip: "10.0.0.1", ms: [1], avg: 1 },
      { hop: 2, ip: null, ms: [], avg: null },
      { hop: 3, ip: "172.19.1.1", ms: [38], avg: 38 },
      { hop: 4, ip: "172.17.1.1", ms: [56], avg: 56 },
    ],
    jump: { hop: 4, from: 3, to: 4, addedMs: 18 },
    sentence: "203.0.113.9: 4 hops; the biggest increase is hop 3 → 4 (+18 ms). 1 hop did not answer and carry no figure.",
  },
};

/* 1. A running watch: server, figures, spike, samples, caveat, regions and route. */
{
  const lines = plain(views(running).viewLive(120));
  assert.match(lines, /Live watch · 203\.0\.113\.9:27015 via cs2 · watching 24s of 300s/, "the server and the running window");
  assert.match(lines, /tcp avg 24\.3 ms · p95 31\.2 ms · jitter 2\.1 ms · failed handshakes 0%/, "TCP figures name failed handshakes");
  assert.match(lines, /udp avg 26\.7 ms · p95 34\.0 ms · jitter 3\.2 ms · conditional loss 4% · unanswered 1/, "UDP figures");
  assert.match(lines, /1 over 50 ms above the 26 ms median \(worst 88 ms/, "the spike keeps its worst value and time");
  assert.match(lines, /spikes tcp: none · udp: 1 over 50 ms/, "the spike is reported per series");
  assert.match(lines, /t\+0s\s+24\.1\s+26\.2/, "a sample row carries both directions");
  assert.match(lines, /t\+1s\s+refused\s+closed/, "a refused handshake and a closed UDP port are named, not timed");
  assert.match(lines, /samples every tick started on schedule; mean gap 1000\.4 ms/, "the kept sampling is shown");
  assert.match(lines, /local counters WLAN: discarded in 0, out 1/, "the one adapter's counters are shown");
  assert.match(lines, /unanswered, not as packet loss/, "the loss caveat is on screen");
  assert.match(lines, /EU central is closest at 24\.4 ms/, "the region verdict");
  assert.match(lines, /Route 203\.0\.113\.9/, "the route block");
  assert.match(lines, /the biggest increase is hop 3 → 4 \(\+18 ms\)/, "and where the path jumped");
  assert.match(lines, /L stop · F find UDP · g regions · T trace/, "the keys for the section");
  log.push("running     figures, spike, sample rows, caveat, regions and route all drawn");
}

/* 1b. A captured flow is probable, not confirmed: the header and the note say so. */
{
  const probable = {
    ...running,
    target: { ...running.target, probable: true, unverified: undefined },
    targetNote:
      "Probable match flow: the capture saw a sustained UDP stream from the cs2 process to this address. Voice chat, telemetry, relay and matchmaking also use UDP, so this may not be the match server. Enter the match server as host:port when you know it.",
  };
  const lines = plain(views(probable).viewLive(120));
  assert.match(lines, /probable match flow/, "the header names the probable flow");
  assert.match(lines, /telemetry, relay and matchmaking/, "the note names the other UDP services");
  assert.doesNotMatch(lines, /unverified/, "and the row is not marked unverified");
  log.push("probable    header and note say probable match flow, not confirmed");
}

/* 2. No game: the shared sentence, the manual fallback and no invented figure anywhere. */
{
  const empty = {
    running: false,
    stopping: false,
    stopped: false,
    reason: "no-game",
    message: NO_GAME_TEXT,
    target: null,
    candidates: [],
    startedAt: null,
    seconds: 300,
    intervalMs: 1000,
    elapsedSeconds: 0,
    ticks: 0,
    summary: {
      ticks: 0,
      tcp: { sent: 0, probes: 0, refused: 0, replies: 0, avg: null, p95: null, jitter: null, loss: null },
      udp: { sent: 0, replies: 0, closed: 0, unanswered: 0, avg: null, p95: null, jitter: null, loss: null },
      spikes: { tcp: { count: 0 }, udp: { count: 0 } },
    },
    spikes: { tcp: "none", udp: "none" },
    local: null,
    samples: [],
    caveat: "…",
    regions: null,
    trace: null,
  };
  const lines = plain(views(empty).viewLive(120));
  assert.match(lines, /Live watch · no server · not running/);
  assert.match(lines, /No game process with an established connection was found/, "the shared no-game sentence");
  assert.match(lines, /enter the server as host:port/, "and the way to watch anyway");
  assert.doesNotMatch(lines, /\d+\.\d ms/, "no latency is invented");
  assert.match(views(empty).navBar("live"), /l live/, "the key line offers the live view");
  assert.match(views(empty).TITLES.live, /Live match/, "and the view has a title");
  log.push("no game     sentence and fallback shown, no figure invented, key line names l live");
}

/* 2b. The first second of a watch: a server is named, no sample exists yet, and the no-game
 * sentence must not appear next to it. */
{
  const starting = {
    ...running,
    ticks: 0,
    elapsedSeconds: 0,
    startedAt: null,
    samples: [],
    summary: {
      ticks: 0,
      tcp: { sent: 0, probes: 0, refused: 0, replies: 0, avg: null, p95: null, jitter: null, loss: null },
      udp: { sent: 0, replies: 0, closed: 0, unanswered: 0, avg: null, p95: null, jitter: null, loss: null },
      spikes: { tcp: { count: 0 }, udp: { count: 0 } },
    },
    spikes: { tcp: "none", udp: "none" },
    regions: null,
    trace: null,
  };
  const lines = plain(views(starting).viewLive(120));
  assert.match(lines, /Live watch · 203\.0\.113\.9:27015 via cs2 · watching 0s of 300s/, "the header names the server already");
  assert.doesNotMatch(lines, /No game process/, "no no-game sentence while a named server is being watched");
  assert.match(lines, /The watch is starting: the first handshake and UDP query are on their way/, "and the shared sentence says it instead");
  assert.match(lines, /L stop · F find UDP · g regions · T trace/, "L offers to stop it");
  const carried = plain(views({ ...starting, starting: "The watch is starting (from the engine)." }).viewLive(120));
  assert.match(carried, /\(from the engine\)/, "a sentence from the engine is printed as it comes");
  log.push("starting    no no-game sentence before the first sample of a named server");
}

/* 3. A finished watch keeps its numbers and says it ended by itself. */
{
  const finished = { ...running, running: false, elapsedSeconds: 31, ticks: 31, message: "203.0.113.9:27015 watched for 31 s — 31 samples." };
  const lines = plain(views(finished).viewLive(120));
  assert.match(lines, /finished 31s · 31 samples/, "the header says it finished");
  assert.match(lines, /watched for 31 s — 31 samples/, "with the engine's message");
  assert.match(lines, /avg 24\.3 ms/, "and the figures stay");
  log.push("finished    figures stay on screen with the finished message");
}

/* 4. A query nobody answers: no figure is printed, and no dash stands where "ms" belongs. */
{
  const silent = {
    ...running,
    ticks: 12,
    elapsedSeconds: 12,
    summary: {
      ...running.summary,
      ticks: 12,
      udp: { sent: 12, replies: 0, closed: 0, unanswered: 12, avg: null, p95: null, jitter: null, loss: null },
      spikes: { tcp: running.summary.spikes.tcp, udp: { count: 0 } },
    },
    spikes: { tcp: "none", udp: "none" },
  };
  const lines = plain(views(silent).viewLive(120));
  assert.match(lines, /udp no answer to the query, 12 unanswered probes/, "the UDP line says what happened");
  assert.doesNotMatch(lines, /— ms/, "no dash is printed next to a unit");
  assert.match(lines, /tcp avg 24\.3 ms/, "the TCP figures stay measured");
  const carried = plain(views({ ...silent, udpSilence: "no answer to the query, 12 unanswered probes (engine)" }).viewLive(120));
  assert.match(carried, /12 unanswered probes \(engine\)/, "the engine's sentence is printed as it comes");
  log.push("silence     no figure invented, no dash beside ms, the engine's sentence is used");
}

/* 5. No completed handshake: the TCP line says so, refused and unanswered apart, no dash. */
{
  const noTcp = {
    ...running,
    ticks: 6,
    elapsedSeconds: 6,
    summary: {
      ...running.summary,
      ticks: 6,
      tcp: { refused: 2, unanswered: 4, avg: null, p95: null, jitter: null, loss: 100 },
      spikes: { tcp: { count: 0 }, udp: running.summary.spikes.udp },
    },
    spikes: { tcp: "none", udp: "none" },
  };
  const lines = plain(views(noTcp).viewLive(120));
  assert.match(lines, /tcp no handshake completed, 2 refused, 4 unanswered/, "the TCP line says what happened");
  assert.doesNotMatch(lines, /— ms/, "no dash is printed next to a unit");
  assert.match(lines, /udp avg 26\.7 ms/, "the answered UDP figures stay");
  const carried = plain(views({ ...noTcp, tcpSilence: "no handshake completed, 2 refused (engine)" }).viewLive(120));
  assert.match(carried, /2 refused \(engine\)/, "the engine's sentence is printed as it comes");
  log.push("no tcp      no figure invented, no dash beside ms, the engine's sentence is used");
}

console.log("\ntui live view");
for (const line of log) console.log(`  ${line}`);
console.log("\nall tui live checks passed");
