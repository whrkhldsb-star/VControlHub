import type { CounterDto, NetworkCounters } from "./counters";
import type { HealthEndpoint, sampledEndpoint } from "./sample-scope";

export type HostFacts = {
  arch: string | null;
  kernel: string | null;
  os: string | null;
  cpuModel: string | null;
  /** systemd-detect-virt's answer ("kvm", "lxc", "none" for bare metal…). */
  virtualization: string | null;
  processes: number | null;
  tcpConnections: number | null;
  udpConnections: number | null;
};

export type ServerMetrics = {
  /** `loadAvg` is null where the host has none (Windows). */
  cpu: { usagePercent: number | null; cores: number; loadAvg: [number, number, number] | null };
  memory: { totalMb: number; usedMb: number; availableMb: number; usagePercent: number };
  /** Swap usage percent when SwapTotal > 0; undefined when host has no swap. */
  swapUsagePercent?: number;
  disk: Array<{ mount: string; totalGb: string; usedGb: string; usagePercent: number }>;
  network: NetworkCounters[];
  uptime: string;
  /** When the values were sampled on the host (an Agent report's own time). */
  timestamp: string;
  /** Which channel produced the sample. */
  source?: "agent" | "ssh";
  /** Architecture, kernel, OS, CPU model, virtualization, process and socket counts; absent from older Agents. */
  system?: HostFacts;
};

export type HealthStatus =
  | "healthy"
  | "warning"
  | "critical"
  | "offline"
  | "unknown";

export type ServerHealth = {
  [sampledEndpoint]?: HealthEndpoint;
  /** Ownership when a background or rule-directed sample was selected. */
  sampledTeamId?: string | null;
  serverId: string;
  serverName: string;
  host: string;
  enabled: boolean;
  status: HealthStatus;
  cpu?: number;
  mem?: number;
  /** Absolute memory usage from /proc/meminfo (MiB). */
  memUsedMb?: number;
  memTotalMb?: number;
  diskMax?: number;
  /** Human labels from `df` for primary/root mount (e.g. "12G", "50G"). */
  diskUsedLabel?: string;
  diskTotalLabel?: string;
  loadAvg1m?: number;
  networkInKbps?: number;
  networkOutKbps?: number;
  /** Cumulative interface counters (sum of non-lo ifaces) since boot. */
  networkRxBytes?: CounterDto;
  networkTxBytes?: CounterDto;
  monthlyRxBytes?: CounterDto;
  monthlyTxBytes?: CounterDto;
  /** ISO time of the first sample counted when that is well after the month started. */
  monthlyTrafficSince?: string;
  swapUsagePercent?: number;
  /** The host's own words ("19 days, 4:12"), and the same in seconds where they could be read. */
  uptime?: string;
  uptimeSeconds?: number;
  /** RTT of the lightweight TCP probe that ran before the SSH pull.
   *  Present whenever the probe succeeded (status !== "offline" due to
   *  network error). Absent for disabled servers and for the "host up
   *  but never reached by probe" historical records. */
  latencyMs?: number;
  /** Outcome of the TCP probe when one ran for this check; absent when the
   *  check relied on a fresh Agent report instead. */
  probeStatus?: "ok" | "failed";
  lastCheck: string;
  metrics?: ServerMetrics;
  /** Reachable, with nothing to measure: a Windows server without the agent
   *  has no metrics channel (collection is SSH-only, Linux-only), so the TCP
   *  probe is its whole check. */
  metricsUnavailable?: boolean;
  error?: string;
  /** What failed, for the page to say in its language; `errorDetail` is the reason as the system gave it. */
  errorKind?: "network" | "ssh" | "collection";
  errorDetail?: string;
};
