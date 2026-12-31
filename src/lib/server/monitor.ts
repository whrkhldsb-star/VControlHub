import type { ServerMetrics } from "@/lib/monitoring";
import { parseNetworkCounter } from "@/lib/monitoring/counters";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";
import { execRemoteCommand, buildSshParamsFromServer, usesAgentOnly } from "@/lib/ssh/client";
import { prisma } from "@/lib/db";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { t } from "@/lib/i18n/service-translations";
import { describeSshFailure } from "@/lib/ssh/failure-sentence";
import { sshFailureKind } from "@/lib/ssh/host-key-error";
import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import { HOST_FACTS_SCRIPT, parseHostFacts } from "./host-facts";
import { probeBeforeSample } from "./sample-probe";

/** `connected`: the platform got in and ran its script; only what came back was no reading. */
export type MonitorError = { error: string; serverId: string; connected?: true };
/** A live check that could not read the server, and whether its host answered the probe a sample starts with. */
export type LiveCheckFailure = MonitorError & { errorKind?: "network" | "ssh"; probeStatus?: "ok" | "failed" };

const MAX_PARSED_NET_ROWS = 64;

/** One statement per line; joined by "; " into the single line the remote shell runs. */
const BASE_MONITOR_SCRIPT = [
  `echo "===CPU==="`,
  `nproc 2>/dev/null || echo 1`,
  `cat /proc/loadavg 2>/dev/null || echo "0 0 0"`,
  `cpu1=$(awk '/^cpu /{idle=$5+$6; total=0; for(i=2;i<=NF;i++) total+=$i; printf "%.0f %.0f\\n", idle, total; exit}' /proc/stat 2>/dev/null)`,
  `sleep 0.5 2>/dev/null || sleep 1`,
  `cpu2=$(awk '/^cpu /{idle=$5+$6; total=0; for(i=2;i<=NF;i++) total+=$i; printf "%.0f %.0f\\n", idle, total; exit}' /proc/stat 2>/dev/null)`,
  `echo "$cpu1 $cpu2" | awk '{di=$3-$1; dt=$4-$2; if(NF==4 && dt>0 && di>=-16 && di<=dt+16){if(di<0) di=0; if(di>dt) di=dt; printf "%.0f %.0f\\n", di, dt} else print "unavailable"}'`,

  `echo "===MEM==="`,
  `awk '/MemTotal:/{t=$2} /MemAvailable:/{a=$2} END{if(t>0){printf "%d %d %d\\n", t/1024, (t-a)/1024, a/1024}else{print "0 0 0"}}' /proc/meminfo 2>/dev/null || echo "0 0 0"`,

  `echo "===SWAP==="`,
  `awk '/SwapTotal:/{t=$2} /SwapFree:/{f=$2} END{if(t>0){printf "%d %d\\n", t/1024, (t-f)/1024}else{print "0 0"}}' /proc/meminfo 2>/dev/null || echo "0 0"`,

  `echo "===DISK==="`,
  `vch_df=$(df -h --output=size,used,pcent,target -x tmpfs -x devtmpfs -x squashfs 2>/dev/null | tail -n +2)`,
  `if [ -n "$vch_df" ]; then echo "$vch_df"; else df -h -P 2>/dev/null | awk 'NR>1 && $1!="tmpfs" && $1!="devtmpfs" && $1!="squashfs" && $1!="shm" {print $2,$3,$5,$6}'; fi`,

  `echo "===LOAD==="`,
  `uptime 2>/dev/null || echo "unknown"`,

  `echo "===NET==="`,
  `awk 'NR>2 && $1!="lo:" {gsub(/:/,"",$1); print $1,$2,$10}' /proc/net/dev 2>/dev/null | head -n ${MAX_PARSED_NET_ROWS} || echo ""`,
].join("; ");
/**
 * Metric sections, then host facts (an Agent embeds this script when it is installed).
 *
 * The disk rows are "size used percent mount". A df without --output (BusyBox, old coreutils) prints nothing for the
 * first form, so the POSIX form is reshaped to the same four columns; a `cmd | tail || fallback` never reaches its
 * fallback, because the pipeline's status is tail's.
 */
export const MONITOR_SCRIPT = `${BASE_MONITOR_SCRIPT}; ${HOST_FACTS_SCRIPT}`;

/* ── Parse helpers ────────────────────────────────────────── */

function parseFloatOr(val: string, fallback: number): number {
  const n = parseFloat(val);
  return Number.isNaN(n) ? fallback : n;
}

/**
 * The ===CPU=== section's third line is "idleTicks totalTicks" over the last
 * half second (two /proc/stat reads): a single read is cumulative since boot,
 * which reported the boot-time average, not current load.
 */
function parseCpuSection(lines: string[]): ServerMetrics["cpu"] {
  const cores = parseInt(lines[0] || "1", 10) || 1;
  // A host that has no load average (Windows) sends "0 0 0"; an idle Linux host "0.00 0.00 0.00".
  const load = lines[1]?.trim() || "0 0 0";
  const [one, five, fifteen] = load.split(/\s+/).map((value) => parseFloatOr(value, 0));
  const loadAvg: ServerMetrics["cpu"]["loadAvg"] = load === "0 0 0" ? null : [one ?? 0, five ?? 0, fifteen ?? 0];
  const values = lines[2]?.trim().split(/\s+/).map(Number) ?? [];
  const [idle, total] = values;
  const usage = values.length === 2 && values.every(Number.isFinite) && total! > 0 && idle! >= 0 && idle! <= total!
    ? Math.round((1 - idle! / total!) * 1000) / 10
    : values.length === 1 && lines[2]?.trim() ? idle : undefined;
  return { usagePercent: usage !== undefined && Number.isFinite(usage) && usage >= 0 && usage <= 100 ? usage : null, cores, loadAvg };
}

function parseMemSection(line: string): ServerMetrics["memory"] {
  const parts = line.trim().split(/\s+/);
  const totalMb = parseFloatOr(parts[0]!, 0);
  const usedMb = parseFloatOr(parts[1]!, 0);
  const availableMb = parseFloatOr(parts[2]!, 0);
  const usagePercent = totalMb > 0 ? Math.round((usedMb / totalMb) * 1000) / 10 : 0;
  return { totalMb: Math.round(totalMb), usedMb: Math.round(usedMb), availableMb: Math.round(availableMb), usagePercent };
}

/** Parse `totalMb usedMb` from ===SWAP===; returns undefined when host has no swap. */
function parseSwapUsagePercent(line: string): number | undefined {
  const parts = line.trim().split(/\s+/);
  const totalMb = parseFloatOr(parts[0]!, 0);
  const usedMb = parseFloatOr(parts[1]!, 0);
  if (totalMb <= 0) return undefined;
  return Math.min(100, Math.max(0, Math.round((usedMb / totalMb) * 1000) / 10));
}

const MAX_PARSED_DISK_ROWS = 256;

function parseDiskSection(lines: string[]): ServerMetrics["disk"] {
  const result: ServerMetrics["disk"] = [];
  for (const line of lines) {
    if (result.length >= MAX_PARSED_DISK_ROWS) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    result.push({
      mount: parts[parts.length - 1]!.slice(0, 256),
      totalGb: parts[0]!.slice(0, 32),
      usedGb: parts[1]!.slice(0, 32),
      usagePercent: parseFloatOr(parts[2]!.replace("%", ""), 0),
    });
  }
  return result;
}

function parseNetSection(lines: string[]): ServerMetrics["network"] {
  const result: ServerMetrics["network"] = [];
  for (const line of lines) {
    if (result.length >= MAX_PARSED_NET_ROWS) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    // The two counters are the last fields; the adapter name is whatever comes before them. Windows
    // names have spaces ("Ethernet 2", "以太网 2", "vEthernet (WSL)"): reading the name as the first word
    // took part of it for the received bytes and merged adapters that share a first word.
    result.push({
      iface: parts.slice(0, -2).join(" ").slice(0, 64),
      rxBytes: parseNetworkCounter(parts[parts.length - 2]!),
      txBytes: parseNetworkCounter(parts[parts.length - 1]!),
    });
  }
  return result;
}

/**
 * A real `uptime` line is under 100 characters. The text comes from the managed
 * host (or a customer's own Agent), so it is cut before it meets a pattern that
 * rescans from every "up": a 64 000-character "up up up …" took over a second
 * and a 16 MB SSH output never finished.
 */
const UPTIME_TEXT_MAX_CHARS = 300;

function parseUptime(line: string): string {
  const text = line.trim().slice(0, UPTIME_TEXT_MAX_CHARS);
  const match = text.match(/up\s+(.+?),\s*\d+\s*user/);
  return match ? match[1]!.trim() : text;
}

/* ── Main collect function ────────────────────────────────── */

function splitSection(output: string, marker: string): string[] {
  const start = output.indexOf(marker);
  if (start === -1) return [];
  const afterMarker = output.slice(start + marker.length);
  const nextSection = afterMarker.search(/===\w+===/);
  const section = nextSection > 0 ? afterMarker.slice(0, nextSection) : afterMarker;
  return section.split("\n").filter((l) => l.trim());
}

export function parseMonitorScriptOutput(stdout: string): ServerMetrics {
  const cpu = parseCpuSection(splitSection(stdout, "===CPU==="));
  const memLine = splitSection(stdout, "===MEM===").join(" ");
  const memory = parseMemSection(memLine);
  const swapLine = splitSection(stdout, "===SWAP===").join(" ");
  const swapUsagePercent = parseSwapUsagePercent(swapLine);
  const disk = parseDiskSection(splitSection(stdout, "===DISK==="));
  const netLines = splitSection(stdout, "===NET===");
  const network = parseNetSection(netLines);
  const uptimeLine = splitSection(stdout, "===LOAD===").join(" ");
  const uptime = parseUptime(uptimeLine);
  const system = parseHostFacts(splitSection(stdout, "===SYS==="));

  return {
    cpu,
    memory,
    ...(swapUsagePercent !== undefined ? { swapUsagePercent } : {}),
    disk,
    network,
    uptime,
    timestamp: new Date().toISOString(),
    ...(system ? { system } : {}),
  };
}

/**
 * Guard against a truncated / garbled monitor payload silently parsing to
 * all-zero metrics. Every parse helper falls back to 0 on bad input, so a
 * host that returned no usable telemetry (SSH answered but the command output
 * was cut off, or /proc was unreadable) would parse to cpu=0 / mem=0 / empty
 * disk — which `evaluateHealth` reports as a perfectly "healthy" green server,
 * masking that we have zero real data. A genuine Linux host always emits the
 * section markers and reports MemTotal > 0, so treat their absence as a
 * collection failure (→ caller maps to "warning": host online but metrics
 * unusable) rather than fabricating a healthy reading.
 */
export function isUsableMonitorOutput(stdout: string, metrics: ServerMetrics): boolean {
  if (!stdout.includes("===CPU===") || !stdout.includes("===MEM===")) return false;
  return metrics.memory.totalMb > 0;
}


export async function collectServerMetrics(serverId: string, signal?: AbortSignal, endpoint?: SshEndpointIdentity & { teamId: string | null }): Promise<ServerMetrics | MonitorError> {
  signal?.throwIfAborted();
  const locale = await getServerLocale();
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  try {
    const server = await prisma.server.findUnique({
      where: { ...endpoint, id: serverId },
      include: { sshKey: { select: SSH_KEY_CREDENTIAL_SELECT } },
    });

    if (!server) return { error: tr("backend.server.monitor.notFound"), serverId };
    if (!server.enabled) return { error: tr("backend.server.monitor.disabled"), serverId };

    if (
      server.managementMode === "AGENT" &&
      server.agentMetricsRaw &&
      server.agentMetricsAt &&
      Date.now() - server.agentMetricsAt.getTime() < 3 * 60_000
    ) {
      const agentMetrics = parseMonitorScriptOutput(server.agentMetricsRaw);
      if (!isUsableMonitorOutput(server.agentMetricsRaw, agentMetrics)) {
        return { error: tr("backend.server.monitor.metricsUnavailable"), serverId, connected: true };
      }
      // The values are the Agent's last report, not a reading taken now.
      return { ...agentMetrics, timestamp: server.agentMetricsAt.toISOString(), source: "agent" };
    }

    // Windows has no SSH channel to collect from: the only metrics source is
    // the agent. Report that instead of falling through to buildSshParamsFromServer,
    // whose "Linux only" rejection would read as a bug here.
    if (server.operatingSystem === "WINDOWS") {
      return {
        error: server.managementMode === "AGENT"
          ? tr("backend.server.windowsMetricsUnavailable")
          : tr("backend.server.linuxOnly"),
        serverId,
      };
    }

    const sshParams = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
    const { stdout, exitCode } = await execRemoteCommand({ ...sshParams, command: MONITOR_SCRIPT, timeout: 15_000, ...(signal ? { signal } : {}) });

    if (exitCode !== 0 && !stdout) {
      return { error: tr("backend.server.monitor.sshCommandFailed"), serverId, connected: true };
    }

    const metrics = parseMonitorScriptOutput(stdout);
    if (!isUsableMonitorOutput(stdout, metrics)) {
      return { error: tr("backend.server.monitor.metricsUnavailable"), serverId, connected: true };
    }
    return { ...metrics, source: usesAgentOnly(sshParams) ? "agent" : "ssh" };
  } catch (err) {
    if (signal?.aborted) throw err;
    const message = err instanceof Error ? err.message : tr("backend.server.monitor.unknownError");
    const known = sshFailureKind(message) !== null;
    return {
      error: known ? describeSshFailure(message, locale) : tr("backend.server.monitor.connectionFailed", { message }),
      serverId,
    };
  }
}

/**
 * A server card's live check: the metrics, or why they could not be read and whether the host answered the same probe
 * the health collector starts a sample with, so the card judges the server with `isUnmanageable` as the node status
 * page and the offline alert do.
 */
export async function checkServerNow(serverId: string, endpoint: SshEndpointIdentity & { teamId: string | null }): Promise<ServerMetrics | LiveCheckFailure> {
  const result = await collectServerMetrics(serverId, undefined, endpoint);
  if (!("error" in result) || result.connected) return result;
  const server = await prisma.server.findUnique({
    where: { ...endpoint, id: serverId, enabled: true },
    select: { host: true, port: true, origin: true, managementMode: true, agentLastSeenAt: true },
  });
  if (!server) return result;
  const probe = await probeBeforeSample(server);
  return { ...result, errorKind: probe.ok ? "ssh" : "network", ...(probe.probeStatus ? { probeStatus: probe.probeStatus } : {}) };
}
