/**
 * Operation-task DTO boundary.
 *
 * Extracted from `src/lib/operation-task/service.ts` so client-side
 * code (operation-task-list-client.tsx, page.tsx) and the API route
 * (api/operation-tasks/route.ts) can reach for these types without pulling
 * the whole service module — which transitively imports Prisma, runtime
 * settings, the DB pool and a stack of server-only helpers — into the
 * client bundle.
 *
 * Service.ts re-exports everything declared here so existing call sites
 * keep working unchanged. New client code must import from this module.
 *
 * Pure types only — no runtime side effects, no Prisma, no DB. The shape
 * of `OperationTask` is the wire contract between server and client; if
 * you change a field here, every layer (route, service, client) sees the
 * change in the type system simultaneously.
 */

import type { CommandOriginFilter } from "@/lib/command/filed-through";
import type { CommandTargetCounts } from "@/lib/command/target-summary";

export type { RemediationEvidence } from "./remediation";

export type OperationTaskSource =
  | "job"
  | "command"
  | "scheduled"
  | "download"
  | "sync"
  | "backup"
  | "deployment";

export type OperationTaskStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  /** Turned down in review, so it never ran: neither a failure nor waiting on anyone. */
  | "rejected"
  | "cancelled"
  | "paused";

export type OperationTask = {
  id: string;
  source: OperationTaskSource;
  sourceId: string;
  title: string;
  titleHidden?: boolean;
  status: OperationTaskStatus;
  /** Underlying domain status (e.g. `PENDING_APPROVAL`, `RUNNING`, `FAILED`) when finer than the bucketed status. */
  rawStatus?: string | null;
  /** Raw `CommandRequest.id` for command / scheduled / linked deployment tasks (never the `command:<id>` list id). */
  commandRequestId?: string | null;
  riskLevel?: string | null;
  origin?: string | null;
  /** The API token a command was filed through: its name and the hint its page shows (never its id). */
  apiToken?: { name: string; hint: string } | null;
  /** Viewer may inspect masked command body & target output via `GET /api/commands/[id]`. */
  canInspectCommand?: boolean;
  /** Viewer may cancel this in-flight or pending-approval command via `PATCH /api/commands`. */
  canCancelCommand?: boolean;
  /** Viewer may open `/commands?fromRequestId=<commandRequestId>` (requires create + readable body). */
  canRerunCommand?: boolean;
  createdAt: string;
  updatedAt: string;
  actor?: string | null;
  progress?: string | null;
  logPreview?: string[];
  /** The command's targets that say most, failed ones first; `targetSummary` counts all of them. */
  targetEvidence?: Array<{
    id: string;
    serverId?: string;
    label: string;
    /** Raw `CommandTarget.status`. */
    status: string;
    exitCode: number | null;
    fallbackReason: string | null;
    outcomeUnknown: boolean;
    finishedAt: string | null;
  }>;
  targetSummary?: CommandTargetCounts;
  /**
   * A queued or running playbook run behind a `playbook.run` job, when the viewer holds playbook:run: it can be
   * stopped from the task centre (`POST /api/playbooks/[playbookId]/runs/[id]/cancel`).
   */
  playbookRun?: { id: string; playbookId: string } | null;
  /** Only the authorized source id travels here. Never include the source URL or storage credentials. */
  action?: { kind: "cancelDownload" | "retryDownload" | "retryBackup"; id: string };
  href?: string;
  workerId?: string | null;
  workerHeartbeatAt?: string | null;
  taskType?: string | null;
  foldedCount?: number;
  // Durable-job event count (claimed / heartbeat / completed /
  // failed / retrying / cancelled). Only set for `source === "job"` tasks;
  // other sources (command, scheduled, download, sync, backup, deployment)
  // don't have the JobEvent timeline.
  eventCount?: number;
};

export type OperationTaskFailureSummary = {
  reason: string;
  total: number;
  sources: OperationTaskSource[];
  latestTaskId: string;
  latestTitle: string;
  latestAt: string;
};

export type OperationTaskSourceSummary = {
  source: OperationTaskSource;
  total: number;
  attention: number;
  failed: number;
  running: number;
  pending: number;
};

export type OperationTaskCounts = {
  all: number;
  running: number;
  awaitingApproval: number;
  failed: number;
  rejected: number;
};

export type OperationTaskListResult = {
  tasks: OperationTask[];
  counts: OperationTaskCounts;
  sourceSummary: OperationTaskSourceSummary[];
  failureSummary: OperationTaskFailureSummary[];
};

export type OperationTaskListSort = "recent" | "attention";

export type OperationTaskListFilters = {
  status?: OperationTaskStatus | OperationTaskStatus[];
  taskType?: string;
  sort?: OperationTaskListSort;
  q?: string;
  awaitingApproval?: boolean;
  /** Where a command came from (`CommandOrigin`): only commands, and deployments as DEPLOYMENT, have one. */
  origin?: CommandOriginFilter;
  apiTokenId?: string;
};

export type OperationTaskListOptions = OperationTaskListFilters & { limit?: number };
