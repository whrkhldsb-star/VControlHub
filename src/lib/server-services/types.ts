/**
 * The services of one server as the services page shows them. Browser-safe: the page imports these types and the
 * action list, the server reads and builds with the rest of the module.
 */

/** What a person can do to a service from the page; each one is filed as a command. */
export const SERVICE_ACTIONS = ["restart", "start", "stop", "enable", "disable"] as const;
export type ServiceAction = (typeof SERVICE_ACTIONS)[number];

/** systemd on Linux, the Service Control Manager on Windows. */
export type ServiceSystem = "systemd" | "windows";

export type ServiceState = "running" | "exited" | "stopped" | "failed" | "restarting" | "starting" | "stopping" | "paused";

/** "boot": starts with the system; "manual": started by hand or by another unit; "disabled": cannot be started. */
export type ServiceStartup = "boot" | "manual" | "disabled" | "other";

/** Why a service stands first: it failed, systemd keeps restarting it, or Windows saw it end with an error. */
export type ServiceAttention = "failed" | "restart_loop" | "exit_code";

export type ManagedService = {
  /** The unit (`nginx.service`) or service name (`MSSQL$SQLEXPRESS`): what a command names. */
  name: string;
  /** The unit's description; on Windows the display name. */
  description: string;
  state: ServiceState;
  startup: ServiceStartup;
  /** Windows "Automatic (Delayed Start)". */
  delayed: boolean;
  /** When it entered its running state (ISO 8601), when known. */
  since: string | null;
  attention: ServiceAttention | null;
  /** The exit code Windows recorded, or systemd's result of the last run ("exit-code", "timeout"…). */
  exitCode: number | null;
  result: string | null;
  /** One of this platform's own services on the server (its Agent, or the platform itself): shown, never changed from the page. */
  platformOwn: boolean;
  /** On the host the platform runs on, what it stands on (its database, its web server): stopping it asks first. */
  platformNeeds?: true;
  /** What the page offers for it, the primary action first. */
  actions: ServiceAction[];
};

export type ServiceListDto = {
  system: ServiceSystem;
  services: ManagedService[];
  /** How the list was read: the Agent, or SSH where the Agent is not running. */
  transport: "agent" | "ssh";
  readAt: string;
};

export type ServiceLogDto = {
  name: string;
  /** journalctl ends with the newest line; the Windows log lists each of its two parts newest first. */
  system: ServiceSystem;
  /** Masked like every command output. */
  text: string;
  truncated: boolean;
  readAt: string;
};

/** The command filed for an action, as the page follows it. */
export type ServiceActionFiled = {
  id: string;
  commandId: string;
  status: string;
  waitingForApproval: boolean;
  finished: boolean;
  replayed?: boolean;
  requiresApproval: boolean;
  riskLevel: string;
};
