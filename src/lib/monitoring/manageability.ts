/**
 * One judgement for a server whose host answers but which the platform can no longer manage: its port answers the
 * probe, and SSH (or the Agent) refuses, times out or fails to report. A stopped sshd, a changed password, a
 * firewall that lets the probe through: the platform can run nothing there, yet the host is up. The node status
 * page, the offline alert and the assistant use this judgement and call it by one word ("无法管理", "Not
 * manageable"); a host that does not answer at all is offline.
 */
type HealthSample = {
  enabled?: boolean;
  /** "network": the host did not answer; "ssh" / "collection": it answered and management failed. */
  errorKind?: string | null;
  /** The TCP probe before the sample; undefined when a fresh Agent report stood in for it. */
  probeStatus?: string | null;
};

export function isUnmanageable(sample: HealthSample): boolean {
  return sample.enabled !== false && sample.probeStatus !== "failed" && (sample.errorKind === "ssh" || sample.errorKind === "collection");
}
