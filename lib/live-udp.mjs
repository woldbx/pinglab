/**
 * The server of a UDP-only match, found by a short Windows kernel network capture.
 *
 * Windows exposes no remote peer for a UDP socket: `Get-NetUDPEndpoint` and `netstat` have no
 * remote column, and the 5-tuple lives only in the kernel's network events. That trace needs
 * administrator rights - measured on this machine: `logman create trace` for
 * `Microsoft-Windows-Kernel-Network` answers "Zugriff verweigert" without them - so this
 * module never runs on its own. It is asked for, the user approves a prompt, and the capture
 * lasts a few seconds.
 *
 * What it reads: event 42 (a UDPv4 datagram sent) and event 58 (a UDPv6 datagram sent) from
 * `Microsoft-Windows-Kernel-Network`. Each event carries PID, size, daddr, saddr, dport and
 * sport. Three details cost a measurement to find and are pinned here: the ports arrive
 * byte-swapped (a datagram to port 53 showed 13568, which is 0x3500), the IPv4 addresses are 4
 * bytes that `BitConverter` turns back into the dotted form, and the IPv6 addresses are the 16
 * bytes of the manifest's `win:IPv6` field. A capture of a real `1.1.1.1:53` send on this
 * machine read back as `1.1.1.1:53` after both fixes, with the sending process named. The
 * IPv6 decoding follows the same manifest; it is checked on bytes, not on a live IPv6 match.
 *
 * What it will not do: prove the match server. A game process also sends UDP to voice chat,
 * telemetry, relays and matchmaking, so a captured flow is a *probable* match flow, never a
 * verified one - the target carries `probable: true` and the engine's sentence says so.
 *
 * How it chooses: a peer must be from a known game, must send at least `MIN_DATAGRAMS` over at
 * least `MIN_SUSTAINED_MS` (a lookup or a keepalive is not a match), must not be on a service
 * port a game is known to use for voice or telemetry, and is then ranked by its sustained rate.
 */
import net from "node:net";

import { gameProcess } from "./live.mjs";
import { runElevated } from "./ps.mjs";

/** How long the capture listens; long enough for a match to send, short enough to sit through. */
export const UDP_CAPTURE_SECONDS = 10;

/**
 * A peer that sent fewer than this is a lookup or a keepalive, not the match. Five was too
 * weak: a launcher can send that many datagrams to a status endpoint in a second.
 */
export const MIN_DATAGRAMS = 20;

/**
 * The flow has to last: a match sends throughout the window, while a lookup is one short burst.
 * A populated-server browser can also answer with a quick burst, so this is a floor, not proof.
 */
export const MIN_SUSTAINED_MS = 1000;

/**
 * The service ports a game process is known to use: STUN, TURN and the voice ports built on
 * them, and HTTPS-over-UDP for telemetry. System ports are not listed: a game process does not
 * send DNS, NTP, mDNS or SSDP, so those entries would describe a case that cannot happen.
 */
const SERVICE_PORTS = new Set([443, 3478, 3479, 5349, 19302]);

/** The capture ran and saw no game traffic: usually means no match is running yet. */
export const UDP_CAPTURE_EMPTY =
  "The 10-second capture saw no sustained datagram stream from a game process. Start the match, then find the server again; or enter the server as host:port.";

/** The prompt was closed, so nothing was captured. */
export const UDP_CAPTURE_CANCELLED =
  "The administrator prompt was closed, so Windows did not run the capture and nothing was measured. Press Find UDP server again and approve the prompt, or enter the server as host:port.";

/** Windows refused the rights the capture needs. */
export const UDP_CAPTURE_REFUSED =
  "Windows did not grant the administrator rights the capture needs, so no UDP peer could be read. Enter the server as host:port instead.";

/**
 * The script the elevated PowerShell runs. It starts the trace, waits, stops it, aggregates
 * the sent datagrams per process and remote endpoint, and assigns `$result`, which the channel
 * returns. `first` and `last` let the ranking measure sustained traffic.
 */
export function udpCaptureScript(seconds = UDP_CAPTURE_SECONDS) {
  const take = Math.max(3, Math.min(30, Math.round(Number(seconds) || UDP_CAPTURE_SECONDS)));
  return `
$file = Join-Path $env:TEMP ('pinglab-udp-' + [guid]::NewGuid().ToString('N') + '.etl')
$name = 'PingLabUdpWatch'
$result = [ordered]@{ ok = $false; message = 'the capture did not finish' }
$started = $false
try {
  & logman stop $name -ets 2>$null | Out-Null
  & logman create trace $name -p 'Microsoft-Windows-Kernel-Network' 0x10 5 -o $file -ets | Out-Null
  $code = $LASTEXITCODE
  # Without rights the trace never starts (measured: exit 5 and "Zugriff verweigert" on this
  # machine). Say so at once instead of waiting out a window that records nothing. A throw
  # would not do it: with a silencing preference PowerShell carries on after the try block,
  # which once reported an empty capture as a success.
  if ($code -ne 0) {
    $result = [ordered]@{ ok = $false; message = ('logman could not start the trace (exit ' + $code + ')') }
  } else {
    $started = $true
    Start-Sleep -Seconds ${take}
    if (-not (Test-Path $file)) { $result = [ordered]@{ ok = $false; message = 'the trace wrote no file' } }
  }
} finally {
  if ($started) { & logman stop $name -ets 2>$null | Out-Null }
}
if ($started -and (Test-Path $file)) {
  try {
  $names = @{}
  Get-Process | ForEach-Object { $names[[int]$_.Id] = $_.ProcessName }
  $seen = @{}
  foreach ($e in (Get-WinEvent -Path $file -Oldest -ErrorAction Stop)) {
    # 42 is a UDPv4 send (4-byte daddr); 58 is a UDPv6 send (16-byte daddr). Both carry
    # PID, size, daddr, saddr, dport, sport in that order.
    if ($e.Id -ne 42 -and $e.Id -ne 58) { continue }
    $p = $e.Properties
    $who = [int]$p[0].Value
    if ($who -le 4) { continue }
    if ($e.Id -eq 58) {
      $dip = ([System.Net.IPAddress]::new([byte[]]$p[2].Value)).ToString()
    } else {
      $dip = ([BitConverter]::GetBytes([uint32]$p[2].Value) -join '.')
    }
    # The manifest types both ports as win:Port, and the IPv4 capture measured them
    # byte-swapped; the same decoding is applied to IPv6.
    $raw = [int]$p[4].Value
    $port = (($raw -band 255) * 256) + (($raw -shr 8) -band 255)
    if (-not $dip -or $port -lt 1) { continue }
    # Counted per process and destination. Two processes writing to one address stay two
    # flows, and one game using two sockets to its server stays one, without a second pass.
    $pname = [string]$names[$who]
    $key = '{0}|{1}|{2}' -f $pname, $dip, $port
    $at = ([double]$e.TimeCreated.ToUniversalTime().Ticks) / 10000.0
    $entry = $seen[$key]
    if (-not $entry) {
      $entry = [ordered]@{ host = $dip; port = $port; process = $pname; datagrams = 0; first = $at; last = $at }
      $seen[$key] = $entry
    }
    $entry.datagrams = [int]$entry.datagrams + 1
    if ($at -lt $entry.first) { $entry.first = $at }
    if ($at -gt $entry.last) { $entry.last = $at }
  }
  $peers = @($seen.Values | Sort-Object -Property datagrams -Descending | Select-Object -First 80)
  $result = [ordered]@{ ok = $true; seconds = ${take}; peers = $peers }
  } catch {
    $result = [ordered]@{ ok = $false; message = $_.Exception.Message }
  }
}
Remove-Item $file -Force -ErrorAction SilentlyContinue
`;
}

/** Whether an address is this machine or its local plumbing, not a remote server. */
function localAddress(host) {
  if (net.isIP(host) === 4) return /^(127\.|0\.0\.0\.0$|169\.254\.)/.test(host);
  const low = host.toLowerCase();
  return low === "::" || low === "::1" || low.startsWith("fe80:") || /^f[cd][0-9a-f]{2}:/.test(low);
}

/** The rows of a capture answer, with local addresses dropped and each flow's span measured. */
export function parseUdpPeers(data) {
  const peers = Array.isArray(data?.peers) ? data.peers : [];
  return peers
    .map((peer) => ({
      host: String(peer?.host ?? "").trim(),
      port: Number(peer?.port),
      process: String(peer?.process ?? "").trim(),
      datagrams: Number(peer?.datagrams) || 0,
      first: Number(peer?.first),
      last: Number(peer?.last),
    }))
    .filter((peer) => net.isIP(peer.host) && !localAddress(peer.host))
    .filter((peer) => Number.isInteger(peer.port) && peer.port > 0 && peer.port < 65536)
    .filter((peer) => Number.isFinite(peer.first) && Number.isFinite(peer.last) && peer.last >= peer.first)
    .map((peer) => ({
      host: peer.host,
      port: peer.port,
      process: peer.process,
      datagrams: peer.datagrams,
      spanMs: Math.max(0, peer.last - peer.first),
    }));
}

/** How much sustained traffic a flow carries: datagrams per second of its own span. */
function datagramRate(peer) {
  const seconds = Math.max(1, (Number(peer?.spanMs) || 0) / 1000);
  return Math.round(((Number(peer?.datagrams) || 0) / seconds) * 10) / 10;
}

/**
 * Only a game's sustained stream is a probable match: a known title, enough datagrams over a
 * long enough span that a lookup is not mistaken for the match, and no service port. The
 * highest sustained rate comes first; equal rates fall back to the larger flow.
 */
export function rankUdpPeers(peers = []) {
  return peers
    .filter((peer) => peer.datagrams >= MIN_DATAGRAMS)
    .filter((peer) => peer.spanMs >= MIN_SUSTAINED_MS)
    .filter((peer) => gameProcess(peer.process))
    .filter((peer) => !SERVICE_PORTS.has(peer.port))
    .sort((a, b) => datagramRate(b) - datagramRate(a) || b.datagrams - a.datagrams)
    .map((peer) => ({
      host: peer.host,
      port: peer.port,
      // The address the probes, the route lookup and the adapter counters use.
      ip: peer.host,
      process: peer.process,
      connections: peer.datagrams,
      datagrams: peer.datagrams,
      rate: datagramRate(peer),
      configured: false,
      label: null,
      // The capture names a flow, not its identity: the same process sends voice, telemetry
      // and matchmaking over UDP. Only the engine's sentence may call it the match server.
      probable: true,
    }));
}

/**
 * Run the capture and return the ranked peers. `run` is injectable so the parse, the ranking
 * and the four answers can be checked without a prompt.
 */
export async function udpServers({ seconds = UDP_CAPTURE_SECONDS, run = runElevated } = {}) {
  const take = Math.max(3, Math.min(30, Math.round(Number(seconds) || UDP_CAPTURE_SECONDS)));
  let answer;
  try {
    answer = await run(udpCaptureScript(take), { timeout: (take + 150) * 1000 });
  } catch (error) {
    return {
      ok: false,
      reason: "failed",
      peers: [],
      message: `The capture did not run (${String(error?.message || error).trim()}). Enter the server as host:port instead.`,
    };
  }
  if (!answer?.ok) {
    const reason = answer?.cancelled ? "cancelled" : "refused";
    return {
      ok: false,
      reason,
      cancelled: Boolean(answer?.cancelled),
      peers: [],
      message:
        reason === "cancelled"
          ? UDP_CAPTURE_CANCELLED
          : answer?.data?.message
            ? `The capture failed inside Windows (${answer.data.message}). Enter the server as host:port instead.`
            : UDP_CAPTURE_REFUSED,
    };
  }
  if (answer.data?.ok === false) {
    const inside = String(answer.data.message || "no reason given").trim();
    // The script's own first failure is Windows refusing the trace: report that as a refusal,
    // with the sentence every surface already prints, instead of a raw HRESULT.
    if (/-2147024891|0x80070005|access is denied|Zugriff verweigert/i.test(inside)) {
      return { ok: false, reason: "refused", peers: [], message: UDP_CAPTURE_REFUSED };
    }
    return {
      ok: false,
      reason: "failed",
      peers: [],
      message: `The capture failed inside Windows (${inside}). Enter the server as host:port instead.`,
    };
  }
  const peers = rankUdpPeers(parseUdpPeers(answer.data));
  if (!peers.length) return { ok: false, reason: "no-udp", peers: [], seconds: take, message: UDP_CAPTURE_EMPTY };
  return { ok: true, seconds: take, peers };
}
