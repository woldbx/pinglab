/**
 * The live watch as one shared object, so the terminal, the desktop window and the page all
 * start, stop and read the same measurement instead of each keeping its own loop.
 *
 * `lib/live.mjs` owns what a watch is (one TCP handshake and one UDP query per interval). This
 * module owns only the state around it: which server, whether it is running, the samples so far,
 * the summary the UI draws, plus the region comparison and the route trace, each run once and
 * cached until the next request. It is deliberately free of terminal/HTML/WinForms code.
 */
import {
  LIVE_CAVEAT,
  LIVE_STARTING_TEXT,
  NO_GAME_TEXT,
  compareRegions,
  counterDelta,
  liveQuery,
  liveServers,
  readCounters,
  regionVerdict,
  scheduleText,
  spikeText,
  summarizeWatch,
  targetNote,
  tcpSilenceText,
  traceJumpText,
  traceRoute,
  udpSilenceText,
  watchServer,
} from "./live.mjs";
import { udpServers } from "./live-udp.mjs";
import { round } from "./probe.mjs";

export const LIVE_DEFAULT_SECONDS = 120;
export const LIVE_MIN_SECONDS = 5;
export const LIVE_MAX_SECONDS = 3600;
/** How many samples one status answer carries; the summary always covers all of them. */
export const LIVE_STATUS_SAMPLES = 60;

/**
 * The flow a capture names, as the watch target. Peers arrive ranked by sustained rate (the
 * busiest first); a peer of the same process as the TCP candidate is preferred, because two
 * games can be running at once and the questioned connection belongs to one of them.
 */
function pickCapturedPeer(peers, tcpTarget) {
  const wanted = String(tcpTarget?.process || "").trim().toLowerCase();
  const same = wanted
    ? peers.filter((peer) => String(peer?.process || "").trim().toLowerCase() === wanted)
    : [];
  return (same.length ? same : peers)[0];
}

export function createLiveSession({
  endpoints = () => [],
  watch = watchServer,
  detect = liveServers,
  udp = udpServers,
  regions = compareRegions,
  trace = traceRoute,
  counters = readCounters,
  now = () => Date.now(),
} = {}) {
  const state = {
    running: false,
    stopRequested: false,
    stopped: false,
    reason: null,
    message: null,
    error: null,
    target: null,
    targetNote: null,
    candidates: [],
    udpCapture: null,
    samples: [],
    startedAt: null,
    endedAt: null,
    seconds: LIVE_DEFAULT_SECONDS,
    intervalMs: 1000,
    schedule: null,
    countersBefore: null,
    countersAfter: null,
    regions: null,
    trace: null,
  };
  let loop = null;
  let regionsBusy = false;
  let traceBusy = false;

  // The endpoint list may come from an async source (the server re-reads config.json per
  // request); awaiting a plain array is harmless, so one shape covers both.
  const gameEndpoints = async () => ((await endpoints()) || []).filter((endpoint) => endpoint.kind === "game");

  const clampSeconds = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return LIVE_DEFAULT_SECONDS;
    return Math.max(LIVE_MIN_SECONDS, Math.min(LIVE_MAX_SECONDS, Math.round(number)));
  };

  const elapsedMs = () => {
    if (!state.startedAt) return 0;
    const end = state.endedAt ?? (state.running ? now() : state.startedAt);
    return Math.max(0, end - state.startedAt);
  };

  /** Everything a surface needs to draw the section, in one plain object. */
  function status() {
    const summary = summarizeWatch(state.samples);
    return {
      running: state.running,
      stopping: state.running && state.stopRequested,
      stopped: state.stopped,
      reason: state.reason,
      message: state.message,
      error: state.error,
      target: state.target,
      // The sentence is built once at start; the flag itself rides on the target.
      targetNote: state.targetNote,
      candidates: state.candidates.slice(0, 6),
      udpCapture: state.udpCapture,
      startedAt: state.startedAt,
      seconds: state.seconds,
      intervalMs: state.intervalMs,
      elapsedSeconds: round(elapsedMs() / 1000),
      ticks: state.samples.length,
      // The schedule the watch actually kept, next to the one it asked for.
      schedule: state.schedule,
      sampling: scheduleText(state.schedule),
      summary,
      // A query that never came back has no figure to print: the sentence is built here, once,
      // so no surface puts a dash where "ms" should follow.
      udpSilence: summary.udp.avg === null ? udpSilenceText(summary.udp) : null,
      tcpSilence: summary.tcp.avg === null ? tcpSilenceText(summary.tcp) : null,
      // The spike sentence is built here, once, so page, window and terminal word it alike.
      spikes: { tcp: spikeText(summary.spikes.tcp), udp: spikeText(summary.spikes.udp) },
      local: counterDelta(state.countersBefore, state.countersAfter),
      samples: state.samples.slice(-LIVE_STATUS_SAMPLES),
      caveat: LIVE_CAVEAT,
      starting: LIVE_STARTING_TEXT,
      regions: state.regions,
      trace: state.trace,
    };
  }

  /**
   * Start watching. Without `host` the current match server is detected; `host` + `port` pins a
   * server the user named, which is the only way to watch a UDP-only match on Windows.
   */
  async function start({
    host = null,
    port = null,
    seconds,
    intervalMs = 1000,
    findUdp = false,
    // A protocol the caller names wins over everything; otherwise a configured endpoint's own
    // `protocol` is used, then the game's query, and a game with none is watched without a UDP
    // probe instead of being sent an echo it will ignore.
    protocol = null,
  } = {}) {
    if (state.running) return { ok: true, already: true, message: "A live watch is already running.", status: status() };
    const total = clampSeconds(seconds ?? LIVE_DEFAULT_SECONDS);
    state.samples = [];
    state.stopped = false;
    state.error = null;
    state.message = null;
    state.reason = null;
    state.target = null;
    state.targetNote = null;
    state.candidates = [];
    state.udpCapture = null;
    state.schedule = null;
    state.countersBefore = null;
    state.countersAfter = null;
    state.endedAt = null;

    let target;
    if (host) {
      const wantedPort = Number(port);
      if (!Number.isInteger(wantedPort) || wantedPort < 1 || wantedPort > 65535) {
        const message = "A pinned server needs host:port, with a port from 1 to 65535 — for example 203.0.113.9:27015.";
        state.reason = "bad-target";
        state.message = message;
        return { ok: false, reason: "bad-target", message, status: status() };
      }
      target = {
        host: String(host),
        port: wantedPort,
        ip: null,
        process: null,
        label: `${host}:${wantedPort}`,
        configured: false,
        pinned: true,
      };
    } else {
      try {
        state.candidates = await detect({ endpoints: await gameEndpoints() });
      } catch (error) {
        const message = `Windows' connection table could not be read (${String(error?.message || error).trim()}), so no match server can be found. Enter the server as host:port to monitor it anyway.`;
        state.reason = "detect-failed";
        state.message = message;
        return { ok: false, reason: "detect-failed", message, status: status() };
      }
      const tcpTarget = state.candidates[0] || null;
      // A game's TCP flow can be its login, store or telemetry service, so a capture that names
      // a UDP flow is always the better evidence of the match. It runs when asked for (one
      // administrator prompt), even when a TCP candidate exists.
      if (findUdp) {
        state.udpCapture = await udp({ seconds: 10 }).catch((error) => ({
          ok: false,
          reason: "failed",
          peers: [],
          message: `The capture did not run (${String(error?.message || error).trim()}). Enter the server as host:port instead.`,
        }));
        const peers = state.udpCapture.peers || [];
        state.candidates = [...peers, ...state.candidates];
        if (peers.length) {
          // A capture names a flow, not its identity: voice chat, telemetry and matchmaking
          // also use UDP. The target is a probable match flow, and the note says so.
          target = { ...pickCapturedPeer(peers, tcpTarget), probable: true };
        } else if (tcpTarget) {
          // The prompt was refused or the capture saw nothing, but the TCP flow remains
          // evidence. It is watched as unverified rather than dropped.
          target = { ...tcpTarget, unverified: true };
        } else {
          state.reason = state.udpCapture.reason || "no-udp";
          state.message = state.udpCapture.message;
          return { ok: false, reason: state.reason, message: state.message, status: status() };
        }
      } else {
        // Nothing was captured: the TCP connection is watched, and labelled as the guess it is.
        target = tcpTarget ? { ...tcpTarget, unverified: true } : null;
      }
      if (!target) {
        state.reason = "no-game";
        state.message = NO_GAME_TEXT;
        return { ok: false, reason: "no-game", message: NO_GAME_TEXT, status: status() };
      }
    }

    const configured = await gameEndpoints();
    const key = `${target.host}:${target.port}`;
    const named = protocol ? String(protocol).trim().toLowerCase() : null;
    target.protocol =
      named ||
      configured.find((endpoint) => `${endpoint.host}:${endpoint.port}` === key)?.protocol ||
      liveQuery(target.process) ||
      (target.pinned ? "echo" : "none");
    state.target = target;
    state.targetNote = targetNote(target);
    state.seconds = total;
    state.intervalMs = intervalMs;
    state.startedAt = now();
    state.running = true;
    state.stopRequested = false;

    loop = (async () => {
      // One adapter, the one the route uses, so another card's errors cannot be read as this
      // match's. A pinned IP is the same address the probes go to.
      state.countersBefore = await counters(target.ip).catch(() => null);
      let finished = false;
      try {
        const result = await watch(target.host, target.port, {
          seconds: total,
          intervalMs,
          protocol: target.protocol,
          shouldStop: () => state.stopRequested,
          onSample: (sample) => state.samples.push(sample),
          // The session reads the adapter counters once around the whole watch; the loop does
          // not read them a second time (each read is a PowerShell start).
          counters: async () => null,
        });
        state.stopped = Boolean(result.stopped);
        state.schedule = result.schedule ?? null;
        finished = true;
      } catch (error) {
        state.error = String(error?.message || error).trim();
        state.message = `Monitoring could not continue: ${state.error}`;
      } finally {
        state.countersAfter = await counters(target.ip).catch(() => null);
        state.running = false;
        state.stopRequested = false;
        state.endedAt = now();
        if (finished) {
          const count = state.samples.length;
          state.message = state.stopped
            ? `Stopped after ${count} sample${count === 1 ? "" : "s"}; the figures below cover what was measured.`
            : `${target.host}:${target.port} watched for ${round(elapsedMs() / 1000)} s — ${count} sample${count === 1 ? "" : "s"}.`;
        }
        loop = null;
      }
    })();

    return { ok: true, target, seconds: total, status: status() };
  }

  /** Ask the loop to stop between probes; it keeps its samples and summarises them. */
  async function stop() {
    if (!state.running) return { ok: true, stopped: false, message: "No live watch is running.", status: status() };
    state.stopRequested = true;
    return {
      ok: true,
      stopped: true,
      message: "Stopping the live watch — the samples so far stay on screen.",
      status: status(),
    };
  }

  /** Wait for the loop to finish (used by tests and by a clean shutdown). */
  async function wait() {
    if (loop) await loop;
    return status();
  }

  /** Compare the route to each region anchor, once per press. */
  async function runRegions() {
    if (regionsBusy) return { ok: false, busy: true, message: "A region comparison is already running.", status: status() };
    regionsBusy = true;
    try {
      const result = await regions();
      state.regions = { ...result, at: now(), verdict: regionVerdict(result) };
      return { ok: true, regions: state.regions, message: state.regions.verdict, status: status() };
    } catch (error) {
      const message = `The region comparison did not complete: ${String(error?.message || error).trim()}`;
      state.regionsError = message;
      return { ok: false, message, status: status() };
    } finally {
      regionsBusy = false;
    }
  }

  /** Trace the route to the watched server, a named host, or the first configured game endpoint. */
  async function runTrace(host = null) {
    if (traceBusy) return { ok: false, busy: true, message: "A route trace is already running.", status: status() };
    const configured = await gameEndpoints();
    const wanted = String(host || state.target?.host || configured[0]?.host || "").trim();
    if (!wanted || !/^[A-Za-z0-9._:-]+$/.test(wanted)) {
      return {
        ok: false,
        message: "Name a host to trace — no match server is known and no game endpoint is configured.",
        status: status(),
      };
    }
    traceBusy = true;
    try {
      const result = await trace(wanted);
      state.trace = { ...result, at: now(), sentence: traceJumpText(result) };
      return { ok: true, trace: state.trace, message: state.trace.sentence, status: status() };
    } catch (error) {
      const message = `The route trace did not complete: ${String(error?.message || error).trim()}`;
      state.traceError = message;
      return { ok: false, message, status: status() };
    } finally {
      traceBusy = false;
    }
  }

  return { start, stop, wait, status, runRegions, runTrace };
}
