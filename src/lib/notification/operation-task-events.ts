/**
 * Typed internal invalidation publisher for `/operation-tasks` real-time WS
 * refresh.
 *
 * Security invariants (INV-WS1..3):
 * - Publishes ONLY an internal routing descriptor across `notification-bus`
 *   (local / PostgreSQL NOTIFY / Redis pub/sub).
 * - This internal descriptor is NEVER forwarded to any browser WebSocket.
 * - Each web server instance resolves ONLY its own connected, currently
 *   authorized browser sessions matching `(teamId, ownerUserId, source, storage)`
 *   and sends them the payload-free `{ type: "operation_tasks:updated" }` signal.
 */
import { z } from "zod";
import { isRecord } from "@/lib/type-guards";
import { getNotificationBus } from "./bus";

export const OPERATION_TASK_BUS_TARGET = "__operation_tasks__";
export const INTERNAL_OPERATION_TASK_EVENT_TYPE = "internal:operation_tasks_updated" as const;

const id = z.string().min(1);
const invalidation = z.object({
  type: z.literal(INTERNAL_OPERATION_TASK_EVENT_TYPE),
  source: z.enum(["job", "command", "download", "sync", "backup", "deployment"]),
  teamId: id.nullable(),
  ownerUserId: id.nullable(),
  storageNodeId: id.nullish(),
  targetPath: z.string().optional(),
  sourceServerId: id.nullish(),
  targetServerId: id.nullish(),
  sourcePath: z.string().nullish(),
});

export type OperationTaskInvalidationPayload = z.infer<typeof invalidation>;
export type OperationTaskEventSource = OperationTaskInvalidationPayload["source"];

export function isOperationTaskInvalidationPayload(
  value: unknown,
): value is OperationTaskInvalidationPayload {
  return isRecord(value) && value.type === INTERNAL_OPERATION_TASK_EVENT_TYPE && invalidation.safeParse(value).success;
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
