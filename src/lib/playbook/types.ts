/**
 * Playbook types — trigger / step / chain shapes.
 *
 * Stored as JSON inside the Playbook model. The shape is closed at the zod
 * boundary (`schema.ts`) so callers and tests can rely on the union of
 * trigger types and step kinds.
 */

// "manual" fires on no schedule and no metric: it runs only when someone starts it (or an alert rule names it).
export const TRIGGER_TYPES = ["cron", "metric", "manual"] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const METRICS = ["cpu_usage", "mem_usage", "disk_usage"] as const;
export type MetricName = (typeof METRICS)[number];

export const OPERATORS = ["gt", "gte", "lt", "lte", "eq"] as const;
export type Operator = (typeof OPERATORS)[number];

export type CronTriggerConfig = {
  expression: string; // 5-field cron
};

export type MetricTriggerConfig = {
  metric: MetricName;
  operator: Operator;
  threshold: number;
};

/** A manual playbook has nothing to configure. */
export type ManualTriggerConfig = Record<string, never>;

export type TriggerConfig = CronTriggerConfig | MetricTriggerConfig | ManualTriggerConfig;

/**
 * Step kinds shipped in M04. Each kind has its own `config` shape; the
 * discriminated union lets the executor pattern-match without an `any`.
 */
export const STEP_TYPES = ["run_command", "send_notification", "call_webhook"] as const;

export type RunCommandStepConfig = {
  command: string;
  // Validated min(1) at the API boundary; empty is rejected at write-time.
  serverIds: string[];
  // Variables are interpolated as {{var}} into the command.
  variables?: Record<string, string>;
};

export type SendNotificationStepConfig = {
  // User id of the recipient. The notification kind defaults to "playbook"
  // and the executor fills in the playbook + run context.
  recipientUserId: string;
  subject: string;
  body: string;
};

export type CallWebhookStepConfig = {
  url: string;
  method: "GET" | "POST" | "PUT";
  headers?: Record<string, string>;
  body?: string; // JSON-encoded; executor will pass through
};

/**
 * The outcomes a step summary reports. Each is a fixed sentence about the receipt's own fields (the linked command
 * request, the attempt, the HTTP status), so the page can say it in the reader's language instead of showing the
 * worker's English.
 */
export const PLAYBOOK_STEP_SUMMARY_CODES = [
  "command_dispatched",
  "command_completed",
  "command_failed",
  "command_timed_out",
  "command_cancelled",
  "command_rejected",
  "command_outcome_unknown",
  "notification_sent",
  "dry_run",
  "run_cancelled",
] as const;
export type PlaybookStepSummaryCode = (typeof PLAYBOOK_STEP_SUMMARY_CODES)[number];

export type PlaybookStepResult = {
  stepId: string;
  status: "running" | "ok" | "failed" | "skipped" | "dry_run";
  startedAt: string;
  completedAt: string;
  // Truncated summary of the step's output; raw output is NOT persisted
  // to keep `stepResults` bounded.
  summary: string;
  /**
   * What `summary` says, as a code the page words in the reader's language (see PLAYBOOK_STEP_SUMMARY_CODES).
   * `summary` stays the English fallback for the audit trail and for rows written before the code existed.
   */
  summaryCode?: PlaybookStepSummaryCode;
  error?: string;
  // Persisted before a command is awaited, allowing a reclaimed parent job
  // to resume polling without dispatching the remote command a second time.
  commandRequestId?: string;
  /** Zero-based attempt, persisted before each retry, including on successful receipts. */
  attempt?: number;
  deadlineAt?: string;
  // Numeric receipt used to reconstruct webhook summaries without copying free-form errors.
  httpStatus?: number;
  outcomeUnknown?: boolean;
  // Persisted before a non-idempotent side effect (webhook/notification) fires,
  // so a reclaimed job refuses to replay it (at-most-once) rather than
  // double-sending. See executor.markSideEffectDispatched.
  sideEffectDispatched?: boolean;
};

/**
 * Discriminated union for the stored `Playbook.steps` JSON. The union is
 * open at the API boundary (the editor builds the literal type) but the
 * zod schema in `schema.ts` enforces the same shape at runtime.
 */
export type PlaybookStep =
  | {
      id: string;
      name: string;
      type: "run_command";
      config: RunCommandStepConfig;
      retry: number;
      timeoutSec: number;
    }
  | {
      id: string;
      name: string;
      type: "send_notification";
      config: SendNotificationStepConfig;
      retry: number;
      timeoutSec: number;
    }
  | {
      id: string;
      name: string;
      type: "call_webhook";
      config: CallWebhookStepConfig;
      retry: number;
      timeoutSec: number;
    };

/**
 * The Playbook record as it lives in the database. The Prisma client
 * narrows `triggerType` and `steps` to JSON, so we re-export a stricter
 * shape that the executor and tests can use directly.
 */
export type PlaybookRecord = {
  id: string;
  name: string;
  description: string | null;
  triggerType: TriggerType;
  triggerConfig: TriggerConfig;
  steps: PlaybookStep[];
  chainRetry: number;
  enabled: boolean;
  nextRunAt: Date | null;
  lastTriggeredAt: Date | null;
  createdById: string | null;
  /**
   * Whether the owner account (whose permissions scheduled/alert runs use) can
   * still run it; false once the creator was deleted or disabled.
   */
  ownerActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

/** The plan at queue time, including steps the run never reached. */
export type PlaybookRunStep = {
  stepId: string;
  name: string;
  targets: string[];
  preview?: string;
};

export type PlaybookRunRecord = {
  id: string;
  playbookId: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  dryRun: boolean;
  triggerContext: unknown;
  triggerKey: string | null;
  stepPlan: PlaybookRunStep[];
  stepResults: PlaybookStepResult[];
  errorMessage: string | null;
  /**
   * Why a failed run stopped, from its failed command step's first failed target: what the run's line says ("step 2
   * “Restart the app” failed: exit code 3") with the error's first line, masked. Absent where the reader may not see it.
   */
  failure?: { stepId: string; serverName: string; exitCode: number | null; stderr: string | null };
  startedAt: Date | null;
  completedAt: Date | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
};
