/* PingLab page — live-view.js
 *
 * Draws what /api/live/status and the live routes return. The sentences that carry a claim
 * ("no game detected", the spike wording, the region verdict, the loss caveat) come from the
 * engine in lib/live.mjs and lib/live-session.mjs; this file only lays them out.
 */

function liveSampleRows(status) {
  if (!status?.samples?.length) return `<p class="empty">No samples yet.</p>`;
  const started = status.startedAt || 0;
  const rows = [...status.samples]
    .slice(-20)
    .reverse()
    .map((s) => {
      const at = started ? Math.max(0, Math.round((s.at - started) / 1000)) : 0;
      const tcp = Number.isFinite(s.tcpMs) ? num(s.tcpMs) : s.tcpState;
      const udp = Number.isFinite(s.udpMs) ? num(s.udpMs) : s.udpState;
      return `<tr><td class="num">t+${at}s</td><td class="num">${tcp}</td><td class="num">${udp}</td></tr>`;
    })
    .join("");
  return `<table class="data-table">
      <thead><tr><th class="num">time</th><th class="num">TCP ms</th><th class="num">UDP ms</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function renderLive(status) {
  const box = $("liveBox");
  if (!box) return;
  const startBtn = $("liveStart");
  const stopBtn = $("liveStop");
  const findBtn = $("liveFindUdp");
  if (startBtn) startBtn.disabled = Boolean(status?.running);
  if (stopBtn) stopBtn.disabled = !status?.running;
  if (findBtn) findBtn.disabled = Boolean(status?.running);
  if (!status) {
    box.innerHTML = `<p class="empty">Reading the live state…</p>`;
    return;
  }

  const t = status.target || {};
  const where = `${esc(t.host || "?")}:${esc(t.port ?? "?")}`;
  const via = t.process ? `via ${esc(t.process)}` : t.pinned ? "(named by you)" : "";
  // A captured flow is probable, not confirmed: the same process also sends voice and
  // telemetry over UDP. Both marks say what the engine's sentence says.
  const mark = t.unverified ? " · unverified" : t.probable ? " · probable match flow" : "";
  const note = status.targetNote ? `<p class="meta warn">${esc(status.targetNote)}</p>` : "";
  // One header for both phases: the starting branch and the running card must not word it apart.
  const when = status.running
    ? `watching ${status.elapsedSeconds}s of ${status.seconds}s${status.stopping ? " — stopping" : ""}`
    : `${status.stopped ? "stopped" : "finished"} after ${status.ticks} samples`;

  if (!status.ticks) {
    // Between pressing Start and the first completed probe there is no figure yet. Saying
    // "no game detected" there would contradict the server named in the header above it.
    if (status.running) {
      box.innerHTML = `<p class="meta"><b>${where}</b> ${via}${mark} · ${when}</p>
      <p class="meta">${esc(status.starting)}</p>
      ${note}`;
      return;
    }
    const bad = status.reason === "no-game" || status.reason === "detect-failed" || status.reason === "bad-target";
    const sentence =
      status.message ||
      "Not monitoring. Start it while a match is running; nothing is probed until you press Start.";
    box.innerHTML = `<p class="meta ${bad ? "warn" : ""}">${esc(sentence)}</p>
      <p class="empty">Windows does not show the remote peer of a UDP socket, and an unfamiliar game process is not guessed at. For a UDP-only match, press <b>Find UDP server</b> and approve the administrator prompt, or enter the server as host:port above and press Start.</p>`;
    return;
  }

  const s = status.summary;
  const spikeBad = !String(status.spikes?.tcp || "").startsWith("none") || !String(status.spikes?.udp || "").startsWith("none");
  // The same rule as the UDP line: no completed handshake means no figure, not a dash.
  const tcpLine =
    s.tcp.avg === null
      ? esc(status.tcpSilence || "no handshake completed")
      : `avg ${num(s.tcp.avg)} ms · p95 ${num(s.tcp.p95)} ms · jitter ${num(s.tcp.jitter)} ms · failed handshakes ${
          s.tcp.failureRate === null ? "—" : `${num(s.tcp.failureRate)}%`
        }${s.tcp.refused ? ` · ${s.tcp.refused} refused (the host answered, no service on that port)` : ""}`;
  // No reply means no figure: the engine's sentence says why, instead of "avg — ms".
  const udpLine =
    s.udp.avg === null
      ? esc(status.udpSilence || "no answer to the query")
      : `avg ${num(s.udp.avg)} ms · p95 ${num(s.udp.p95)} ms · jitter ${num(s.udp.jitter)} ms · conditional loss ${
          s.udp.loss === null ? "—" : `${num(s.udp.loss)}%`
        } · unanswered ${s.udp.unanswered}${s.udp.closed ? ` · ${s.udp.closed} closed` : ""}`;
  box.innerHTML = `<p class="meta"><b>${where}</b> ${via}${mark} · ${when}</p>
    ${note}
    <p class="meta">TCP path: ${tcpLine}<br>
      UDP query: ${udpLine}</p>
    <p class="meta ${spikeBad ? "warn" : "dim"}">Spikes: TCP ${esc(status.spikes?.tcp || "none")} · UDP ${esc(status.spikes?.udp || "none")}</p>
    ${status.sampling ? `<p class="meta dim">Samples: ${esc(status.sampling)}</p>` : ""}
    ${
      status.local
        ? `<p class="meta">Local adapter ${status.local.adapter ? `(${esc(status.local.adapter)}) ` : ""}counters in this window: discarded in ${
            status.local.receivedDiscarded ?? "?"
          }, out ${status.local.outboundDiscarded ?? "?"} · errors in ${status.local.receivedErrors ?? "?"}, out ${
            status.local.outboundErrors ?? "?"
          }</p>`
        : ""
    }
    ${status.message && !status.running ? `<p class="meta">${esc(status.message)}</p>` : ""}
    ${liveSampleRows(status)}
    <p class="sub">${esc(status.caveat || "")}</p>`;
}

function renderLiveRegions(payload) {
  const box = $("liveRegionsBox");
  if (!box) return;
  const regions = payload?.regions;
  if (!regions?.regions?.length) {
    box.classList.remove("hidden");
    box.innerHTML = `<p class="empty">${esc(payload?.message || "The region comparison returned no anchors.")}</p>`;
    return;
  }
  const rows = regions.regions
    .map(
      (r) => `<tr>
        <td>${esc(r.label)}</td>
        <td class="num">${r.avg === null ? "—" : num(r.avg)}</td>
        <td class="num">${num(r.p95)}</td>
        <td class="num">${r.jitter === null ? "—" : num(r.jitter)}</td>
        <td class="num">${r.loss === null ? "—" : `${num(r.loss)}%`}</td>
        <td class="sub">${esc(r.error || r.host)}</td>
      </tr>`,
    )
    .join("");
  box.classList.remove("hidden");
  box.innerHTML = `<table class="data-table">
      <thead><tr><th>Region anchor</th><th class="num">avg ms</th><th class="num">p95</th><th class="num">jitter</th><th class="num">loss</th><th>host</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="meta">${esc(regions.verdict || "")}</p>`;
}

function renderLiveTrace(payload) {
  const box = $("liveTraceBox");
  if (!box) return;
  const trace = payload?.trace;
  if (!trace?.hops?.length) {
    box.classList.remove("hidden");
    box.innerHTML = `<p class="empty">${esc(payload?.message || "The route produced no hops.")}</p>`;
    return;
  }
  const rows = trace.hops
    .map(
      (hop) => `<tr>
        <td class="num">${hop.hop}</td>
        <td>${esc(hop.ip || "*")}</td>
        <td class="num">${hop.ms.length ? esc(hop.ms.join(" / ")) : "no reply"}</td>
        <td class="num">${hop.avg === null ? "—" : num(hop.avg)}</td>
      </tr>`,
    )
    .join("");
  box.classList.remove("hidden");
  box.innerHTML = `<table class="data-table">
      <thead><tr><th class="num">hop</th><th>address</th><th class="num">probes ms</th><th class="num">avg</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="meta">${esc(trace.sentence || payload?.message || "")}</p>`;
}
