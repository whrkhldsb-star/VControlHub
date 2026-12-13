export const AGENT_JOB_HEARTBEAT_MS = 30_000;
/** How long the running Agent may take to report its claimed work before a credential change gives up. */
export const AGENT_DRAIN_BUDGET_MS = 30_000;
/** Both Agent scripts send a metric report at most once per this many seconds. */
export const AGENT_METRICS_INTERVAL_SECONDS = 60;

/** How long past its own timeout a PENDING job may still be claimed (the caller's own grace is 10 s). */
export const AGENT_PENDING_GRACE_MS = 60_000;
/** An unchanged idle heartbeat touches the servers row at most this often. */
export const AGENT_HEARTBEAT_WRITE_INTERVAL_MS = 30_000;
/** Expired jobs retired per claim, so one claim never has to sweep a long backlog. */
export const AGENT_STALE_PENDING_SWEEP = 20;
export const AGENT_OUTPUT_LIMIT = 8 * 1_048_576;
/** Capabilities actually implemented by both the Linux (Python) and Windows (PowerShell) agents. */
export const AGENT_CAPABILITIES = ["metrics", "command"] as const;
/** The Linux Agent also installs the hub's build itself (see agentSelfUpdateFor). */
export const LINUX_AGENT_CAPABILITIES = [...AGENT_CAPABILITIES, "self-update"] as const;
export const AGENT_WINDOWS_TASK_NAME = "VControlHubAgent";
