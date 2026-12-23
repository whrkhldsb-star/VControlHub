const RECENT_OFFLINE_WINDOW_MS = 5 * 60 * 1000;
const AGENT_FRESH_WINDOW_MS = 90 * 1000;

export type ServerAvailabilityInput = {
  operatingSystem?: string | null;
  onboardingStatus?: string | null;
  managementMode?: string | null;
  agentLastSeenAt?: Date | string | null;
  /** A stored SSH login (key or password) and a pinned host key: what an SSH dispatch needs. */
  hasSshCredential?: boolean;
  latestMetric?: { isOnline: boolean; createdAt: Date | string } | null;
};

export function getServerTargetAvailability(input: ServerAvailabilityInput, now = Date.now()) {
  const agentMode = input.managementMode === "AGENT";
  const lastSeenAt = input.agentLastSeenAt ? new Date(input.agentLastSeenAt).getTime() : Number.NaN;
  const agentOnline = agentMode && Number.isFinite(lastSeenAt) && now - lastSeenAt <= AGENT_FRESH_WINDOW_MS;
  if (input.operatingSystem === "WINDOWS" && !agentOnline) {
    return { available: false, reason: agentMode ? "windows-agent-offline" as const : "windows-agent-required" as const };
  }
  if (input.onboardingStatus && input.onboardingStatus !== "READY") {
    return { available: false, reason: "setup-incomplete" as const };
  }
  if (agentOnline) return { available: true, reason: null };
  // Without a live Agent a command reaches the node over SSH, which dispatch refuses without a stored login and a
  // pinned host key: a target it would refuse is not offered.
  if (input.hasSshCredential === false) {
    return { available: false, reason: agentMode ? "agent-offline" as const : "ssh-not-ready" as const };
  }
  const metric = input.latestMetric;
  const checkedAt = metric ? new Date(metric.createdAt).getTime() : Number.NaN;
  if (metric && !metric.isOnline && Number.isFinite(checkedAt) && now - checkedAt <= RECENT_OFFLINE_WINDOW_MS) {
    return { available: false, reason: "recently-offline" as const };
  }
  return { available: true, reason: agentMode ? "ssh-fallback" as const : null };
}

export const OPERATION_TARGET_SELECT = {
  operatingSystem: true, onboardingStatus: true, managementMode: true, agentLastSeenAt: true,
  connectionType: true, sshKeyId: true, password: true, hostKeySha256: true,
  metricSnapshots: { select: { isOnline: true, createdAt: true, probeStatus: true }, orderBy: { createdAt: "desc" }, take: 1 },
} as const;

export function operationTargetAvailability(server: {
  operatingSystem: string; onboardingStatus: string; managementMode: string; agentLastSeenAt: Date | null;
  connectionType: string; sshKeyId: string | null; password: string | null; hostKeySha256: string | null;
  metricSnapshots: { isOnline: boolean; createdAt: Date; probeStatus?: string | null }[];
}) {
  return getServerTargetAvailability({
    operatingSystem: server.operatingSystem, onboardingStatus: server.onboardingStatus,
    managementMode: server.managementMode, agentLastSeenAt: server.agentLastSeenAt,
    hasSshCredential: Boolean(server.hostKeySha256?.trim() && (server.connectionType === "SSH_KEY" ? server.sshKeyId : server.password)),
    latestMetric: server.metricSnapshots?.[0] ?? null,
  });
}
