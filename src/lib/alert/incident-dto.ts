export type AlertIncident = {
  id: string;
  ruleId: string;
  ruleName: string | null;
  ruleTeamName?: string | null;
  serverId?: string | null;
  serverName: string;
  metric: string;
  status: string;
  level: number;
  title: string;
  message: string;
  value: number;
  threshold: number;
  operator: string;
  acknowledgedAt: string | null;
  acknowledgedBy: { id: string; username: string; displayName: string | null } | null;
  escalatedAt: string | null;
  createdAt: string;
  resolvedAt?: string | null;
  closureCause?: "manual" | "sample";
  remediationJobs?: Array<{ jobId: string; name: string; status: string }>;
  /** How often it opened within the last 24 hours. */
  openingsInDay?: number;
  /** This opening and its recovery push nothing to mail, Telegram, WeChat or QQ: it came back too often. */
  pushesHeld?: boolean;
  /** An open measurement incident whose server sends no values any more, with when the last ones came (null: none kept). */
  dataStopped?: { since: string | null } | null;
  /** False for a platform rule's incident seen by a customer: only the rule's owner may acknowledge. */
  canAcknowledge?: boolean;
  /** The rule belongs to the platform, not to a customer. */
  ownedByPlatform?: boolean;
  /** Channels the fired notification has not reached yet. */
  pendingNotifyChannels?: string[];
  /** Next automatic retry; null once retries stopped. */
  nextNotifyAt?: string | null;
  lastNotifyError?: string | null;
};
