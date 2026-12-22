/**
 * Command request titles that are the command itself.
 *
 * The direct-command composer used to fill a blank title with the command's
 * first line (up to 120 characters), and that title is copied into the audit
 * trail (`command.submit`, `command.execute.*` details). Whoever may not read a
 * command's body — not a reviewer (`command:approve`) and not its requester,
 * or without `command:read` at all — must not read it as a title either: not
 * in the audit evidence chain, the audit list, or the audit export. Titles an
 * operator wrote themselves stay visible.
 */
import type { CommandOrigin, Prisma } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import type { Permission, RoleKey } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";

export type CommandBodyViewer = { userId: string; roles: RoleKey[]; permissions?: Permission[] };

/** The title repeats the start of a line of the command (the old blank-title default included). */
export function isCommandDerivedTitle(title: unknown, command: string | null | undefined): boolean {
  if (typeof title !== "string" || typeof command !== "string") return false;
  const label = title.trim();
  if (!label) return false;
  return command.split(/\r?\n/).some((line) => line.trimStart().startsWith(label));
}

/** Who may read a command request's body: the rule of the command list and detail (command/visibility). */
export function canViewerReadCommandBody(viewer: CommandBodyViewer, requesterId: string | null | undefined): boolean {
  if (!sessionHasPermission(viewer, "command:read")) return false;
  return sessionHasPermission(viewer, "command:approve") || (requesterId != null && requesterId === viewer.userId);
}

const DEPLOYMENT_ROLLBACK_KEY = "deployment-rollback:";

type BodyOwnerRow = {
  id: string;
  requesterId: string | null;
  origin: CommandOrigin;
  idempotencyKey?: string | null;
};

/**
 * Whose command text each request carries, for {@link canViewerReadCommandBody}: normally its requester. A deployment
 * rollback is requested by whoever started it, but its text is the deployment author's rendered rollback command,
 * with that author's variables. A teammate who may roll a deployment back must not read it that way, so the owner
 * of a rollback's text is the author of the snapshot it replays. When that can no longer be traced (the rollback
 * record is gone), the owner is null and only approvers read the text.
 */
export async function resolveCommandBodyOwners(
  rows: readonly BodyOwnerRow[],
  db: Pick<Prisma.TransactionClient, "deploymentRollbackRun"> = prisma,
): Promise<Map<string, string | null>> {
  const owners = new Map<string, string | null>(rows.map((row) => [row.id, row.requesterId]));
  const rollbacks = rows.filter((row) => row.origin === "DEPLOYMENT_ROLLBACK");
  if (rollbacks.length === 0) return owners;
  const rollbackIdOf = (row: BodyOwnerRow) =>
    row.idempotencyKey?.startsWith(DEPLOYMENT_ROLLBACK_KEY) ? row.idempotencyKey.slice(DEPLOYMENT_ROLLBACK_KEY.length) : null;
  const keyIds = rollbacks.map(rollbackIdOf).filter((id): id is string => Boolean(id));
  const runs = await db.deploymentRollbackRun.findMany({
    where: { OR: [{ commandRequestId: { in: rollbacks.map((row) => row.id) } }, ...(keyIds.length ? [{ id: { in: keyIds } }] : [])] },
    select: { id: true, commandRequestId: true, snapshot: { select: { createdBy: true } }, sourceRun: { select: { createdBy: true } } },
  });
  const byId = new Map(runs.map((run) => [run.id, run]));
  const byCommand = new Map(runs.flatMap((run) => (run.commandRequestId ? [[run.commandRequestId, run] as const] : [])));
  for (const row of rollbacks) {
    const keyId = rollbackIdOf(row);
    const run = (keyId ? byId.get(keyId) : undefined) ?? byCommand.get(row.id);
    owners.set(row.id, run ? (run.snapshot?.createdBy ?? run.sourceRun?.createdBy ?? null) : null);
  }
  return owners;
}

type DetailRow = { detail: unknown; actorId?: string | null };

/** A record of a command request that carries its title or the start of its command. */
function titledCommandDetail(detail: unknown): { commandRequestId: string; title: string | null; command: boolean; requesterId: string | null } | null {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const { commandRequestId, title, command, requesterId } = detail as Record<string, unknown>;
  return typeof commandRequestId === "string" && commandRequestId && (typeof title === "string" || typeof command === "string")
    ? { commandRequestId, title: typeof title === "string" ? title : null, command: typeof command === "string", requesterId: typeof requesterId === "string" ? requesterId : null }
    : null;
}

/** The detail without the start of its command, marked so a reader knows it was withheld. */
function withoutCommand(detail: unknown): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...(detail as Record<string, unknown>) };
  delete rest.command;
  return { ...rest, commandHidden: true };
}

/** The detail without its title, marked so a reader knows one was withheld. */
export function withoutTitle(detail: unknown): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...(detail as Record<string, unknown>) };
  delete rest.title;
  return { ...rest, titleHidden: true };
}

/**
 * Remove the start of the command, and titles derived from it, from audit
 * entries whose command the viewer may not read. When the request no longer
 * exists, its title cannot be compared and is withheld from everyone but its
 * requester. Other entries are returned untouched.
 */
export async function redactHiddenCommandTitles<Row extends DetailRow>(
  rows: Row[],
  viewer: CommandBodyViewer,
  db: Pick<Prisma.TransactionClient, "commandRequest"> = prisma,
): Promise<Row[]> {
  const titled = rows.map((row) => titledCommandDetail(row.detail));
  const ids = [...new Set(titled.flatMap((entry) => (entry ? [entry.commandRequestId] : [])))];
  if (ids.length === 0) return rows;
  // A reviewer reads every body in scope; nothing to hide from them.
  if (sessionHasPermission(viewer, "command:read") && sessionHasPermission(viewer, "command:approve")) return rows;
  const requests = new Map((await db.commandRequest.findMany({
    where: { id: { in: ids } },
    select: { id: true, requesterId: true, command: true },
  })).map((request) => [request.id, request]));
  return rows.map((row, index) => {
    const entry = titled[index];
    if (!entry) return row;
    const request = requests.get(entry.commandRequestId);
    const requesterId = request ? request.requesterId : entry.requesterId ?? row.actorId ?? null;
    if (canViewerReadCommandBody(viewer, requesterId)) return row;
    // The start of the command is the command: it goes for every such reader. A title goes when it repeats it.
    let detail: unknown = entry.command ? withoutCommand(row.detail) : row.detail;
    if (entry.title !== null && !(request && !isCommandDerivedTitle(entry.title, request.command))) detail = withoutTitle(detail);
    return detail === row.detail ? row : { ...row, detail };
  });
}
