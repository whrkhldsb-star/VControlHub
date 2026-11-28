/**
 * Typed internal invalidation publisher for `/operation-tasks` real-time WS
 * refresh (R20 Item 4).
 *
 * Security invariants (INV-WS1..3):
 * - Publishes ONLY an internal routing descriptor across `notification-bus`
 *   (local / PostgreSQL NOTIFY / Redis pub/sub).
 * - This internal descriptor is NEVER forwarded to any browser WebSocket.
 * - Each web server instance resolves ONLY its own connected, currently
 *   authorized browser sessions matching `(teamId, ownerUserId, source, storage)`
 *   and sends them the payload-free `{ type: "operation_tasks:updated" }` signal.
 */
import { getNotificationBus } from "./notification-bus";

export const OPERATION_TASK_BUS_TARGET = "__operation_tasks__";
export const INTERNAL_OPERATION_TASK_EVENT_TYPE = "internal:operation_tasks_updated" as const;

export type OperationTaskEventSource =
  | "job"
  | "command"
  | "download"
  | "sync"
  | "backup"
  | "deployment";

export type OperationTaskInvalidationPayload = {
  type: typeof INTERNAL_OPERATION_TASK_EVENT_TYPE;
  source: OperationTaskEventSource;
  teamId: string | null;
  ownerUserId: string | null;
  /** Optional storage scoping hints so storage invalidations never leak timing across denied paths. */
  storageNodeId?: string | null;
  targetPath?: string | null;
  sourceServerId?: string | null;
  targetServerId?: string | null;
  sourcePath?: string | null;
};

export function isOperationTaskInvalidationPayload(
  value: unknown,
): value is OperationTaskInvalidationPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === INTERNAL_OPERATION_TASK_EVENT_TYPE &&
    typeof candidate.source === "string"
  );
}

/**
 * Emit a lightweight, fire-and-forget invalidation signal after a committed
 * lifecycle transition on any Operation Tasks backing table.
 */
export function publishOperationTasksUpdated(
  event: Omit<OperationTaskInvalidationPayload, "type">,
): void {
  try {
    getNotificationBus().publish(OPERATION_TASK_BUS_TARGET, {
      type: INTERNAL_OPERATION_TASK_EVENT_TYPE,
      ...event,
    } satisfies OperationTaskInvalidationPayload);
  } catch {
    // Real-time refresh is best-effort; disconnected/reconciliation polling backs it up.
  }
}
