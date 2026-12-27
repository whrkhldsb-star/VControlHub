import { projectPlaybookAuditEntry } from "./playbook-messages";
import { projectDownloadAuditEntry, searchableAuditValue } from "./downloads";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { type ActorType, Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, rawServerScope, rawTeamScope } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { paginationOffset } from "@/lib/http/parse-search-params";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { redactHiddenCommandTitles } from "./command-title";
import { AUDIT_ELEVATED_SEVERITY, AUDIT_EXPORT_MAX_ROWS, AUDIT_SEARCH_DEFAULT_DAYS } from "./filters";

const ACTOR_TYPE_VALUES = new Set<ActorType>(["USER", "ASSISTANT", "SYSTEM"]);

function normalizeActorTypeSearch(search: string): ActorType | null {
  const normalized = search.trim().toUpperCase();
  return ACTOR_TYPE_VALUES.has(normalized as ActorType) ? (normalized as ActorType) : null;
}

type SessionScope = Pick<SessionPayload, "userId" | "roles" | "currentTeamId" | "permissions">;
export type AuditSessionScope = SessionScope;

type ListAuditLogsInput = {
  actorType?: string;
  page?: number;
  pageSize?: number;
  action?: string;
  severity?: string;
  actorId?: string;
  search?: string;
  /** Entries written at or after this moment (an incident's window). */
  from?: Date;
  /** Entries written at or before this moment. */
  to?: Date;
  /** Sort column: time (default), actor name, or action type. */
  sort?: "time" | "actor" | "action";
  direction?: "asc" | "desc";
  /** Omitted only by internal callers without a viewing account. */
  session?: SessionScope | null;
};

export type AuditLogEntry = {
  id: string;
  actorType: string;
  actorId: string | null;
  action: string;
  severity: string;
  detail: Record<string, Prisma.JsonValue>;
  createdAt: Date;
  /** Null for a platform record: one that belongs to no customer. */
  teamId: string | null;
  actor: { username: string; displayName: string | null } | null;
};

export type AuditLogListResult = {
  logs: AuditLogEntry[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

const COMMAND_EXECUTION = "command.execute";
const COMMAND_SUBMISSION = "command.submit";
const SYSTEM_EXPORT = "system.export";
/** Include outcome and autonomous dispatch variants in the corresponding action filter and export. */
const ACTION_FAMILIES = new Set<string>([COMMAND_EXECUTION, SYSTEM_EXPORT, "ai.ops.recommendation.execute"]);
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Which of a record's detail fields a reader's search may match. The start of a command and a command request's
 * title are matched only for a reader who may read that command (redactHiddenCommandTitles withholds them from
 * everyone else): a reviewer, or its requester with `command:read`. Anything else the record shows, every reader of
 * the record may find it by.
 */
function searchableDetailField(session?: SessionScope | null): Prisma.Sql {
  if (!session || (sessionHasPermission(session, "command:read") && sessionHasPermission(session, "command:approve"))) return Prisma.sql`TRUE`;
  const ownCommand = sessionHasPermission(session, "command:read")
    ? Prisma.sql`COALESCE((SELECT r."requesterId" FROM command_requests r WHERE r.id = l.detail->>'commandRequestId'),
      l.detail->>'requesterId', l."actorId") = ${session.userId}`
    : Prisma.sql`FALSE`;
  return Prisma.sql`(field.key NOT IN ('command', 'title') OR COALESCE(l.detail->>'commandRequestId', '') = '' OR ${ownCommand})`;
}

/**
 * True when the row reaches a server for which `hidden` holds: one it names (either half of a sync, each target of
 * a batch, each reading of a metric trigger) or one of the command request, sync job or scheduled task it names,
 * read now. A sync job or scheduled task deleted since leaves only the servers its rows named themselves. Each
 * lookup is gated by the key or action that calls for it and goes through an index. A download batch has one
 * destination. Where a record lacks its server, require a task of this customer to establish that destination.
 */
function reachesServer(hidden: (id: Prisma.Sql) => Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(EXISTS (SELECT 1 FROM jsonb_array_elements_text(
      jsonb_build_array(l.detail->'serverId', l.detail->'sourceServerId', l.detail->'targetServerId')
      || COALESCE(l.detail->'serverIds', '[]'::jsonb)
    ) AS ref(id) WHERE ref.id IS NOT NULL AND ${hidden(Prisma.sql`ref.id`)})
    OR (l.detail ? 'readings' AND EXISTS (SELECT 1 FROM jsonb_array_elements(
      CASE jsonb_typeof(l.detail->'readings') WHEN 'array' THEN l.detail->'readings' ELSE '[]'::jsonb END
    ) AS reading WHERE ${hidden(Prisma.sql`reading->>'serverId'`)}))
    OR (l.detail->>'commandRequestId' IS NOT NULL AND EXISTS (SELECT 1 FROM command_targets t
      WHERE t."commandRequestId" = l.detail->>'commandRequestId' AND ${hidden(Prisma.sql`t."serverId"`)}))
    OR (l.action LIKE 'sync_job.%' AND EXISTS (SELECT 1 FROM sync_jobs j WHERE j.id = l.detail->>'jobId'
      AND (${hidden(Prisma.sql`j."sourceServerId"`)} OR ${hidden(Prisma.sql`j."targetServerId"`)})))
    OR (starts_with(l.action, 'download.') AND NULLIF(l.detail->>'serverId', '') IS NULL AND NOT EXISTS (
      SELECT 1 FROM download_tasks d WHERE d.id = COALESCE(l.detail->>'taskId', l.detail->'succeededTaskIds'->>0)
        AND d."teamId" = l."teamId" AND NOT (${hidden(Prisma.sql`d."serverId"`)})))
    OR (l.action LIKE 'scheduled_task.%' AND EXISTS (SELECT 1 FROM scheduled_tasks task, unnest(task."serverIds") AS task_server(id)
      WHERE task.id = l.detail->>'taskId' AND ${hidden(Prisma.sql`task_server.id`)})))`;
}

/**
 * Records of no customer that concern every view: that the log itself lacks some, and account security. A platform
 * administrator's sign-ins, failed codes, password, two-factor and token changes are filed under no customer
 * (accountSecurityAuditTeam), so that the customer they last selected does not read their addresses and times; a failed
 * sign-in and a password change never name one.
 */
const NEWS_EVERYWHERE = Prisma.sql`(l."teamId" IS NULL AND (starts_with(l.action, 'auth.') OR starts_with(l.action, 'api_token.') OR l.action = 'audit.records_lost'))`;

/**
 * Hide a row that reaches a live server the account cannot read. A deleted server's history stays visible to
 * the customer's auditors: its access rows went with it, and who deleted it is part of that history. An account
 * without `server:read` sees no server's events. Lists, counts, searches, exports and the dashboard's audit
 * widgets all use this predicate.
 */
export function auditScope(session?: SessionScope | null): Prisma.Sql {
  if (!session) return Prisma.sql`TRUE`;
  // Ownership history includes actions taken before a customer was archived.
  const customer = rawTeamScope(session, Prisma.sql`l."teamId"`);
  // Someone guessing a password is news for a platform administrator whichever customer they look at, and the health
  // page links to the missing records from there. Nobody else sees a row of no customer.
  if (isGlobalTeamManager(session)) return session.currentTeamId ? Prisma.sql`(${customer} OR ${NEWS_EVERYWHERE})` : customer;
  // Left as an expression (IS TRUE), the set of hidden servers is hashed once per query instead of being looked
  // up in the servers index for every row of the customer's history.
  const hidden = sessionHasPermission(session, "server:read")
    ? (id: Prisma.Sql) => Prisma.sql`(${id} IN (SELECT s.id FROM servers s WHERE (${rawServerScope(session, "canRead")}) IS NOT TRUE)) IS TRUE`
    : (id: Prisma.Sql) => Prisma.sql`${id} IS NOT NULL`;
  return Prisma.sql`${customer} AND NOT ${reachesServer(hidden)}`;
}

/** How many records the log says it is missing since then (lib/auth/audit-backlog). */
export async function missingAuditRecords(since: Date): Promise<number> {
  const [row] = await prisma.$queryRaw<{ count: number }[]>`
    SELECT COALESCE(sum((detail->>'count')::int), 0)::int AS count FROM audit_logs
    WHERE action = 'audit.records_lost' AND "createdAt" >= ${since}`;
  return row?.count ?? 0;
}

/** The dashboard's latest events, under the same visibility as the audit page. */
export async function listRecentAuditLogs(session: SessionScope, take: number) {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT l.id FROM audit_logs l WHERE ${auditScope(session)}
    ORDER BY l."createdAt" DESC, l.id DESC LIMIT ${take}
  `);
  if (!rows.length) return [];
  return prisma.auditLog.findMany({
    where: { id: { in: rows.map(row => row.id) } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true, action: true, severity: true, actorType: true, createdAt: true,
      actor: { select: { username: true, displayName: true } },
    },
  });
}

function buildAuditWhere(input: ListAuditLogsInput) {
  const clauses = [auditScope(input.session)];
  if (input.action) {
    const action = input.action;
    clauses.push(ACTION_FAMILIES.has(action)
      ? Prisma.sql`(l.action = ${action} OR l.action LIKE ${action + ".%"})`
      : Prisma.sql`l.action = ${action}`);
  }
  if (input.severity === AUDIT_ELEVATED_SEVERITY) clauses.push(Prisma.sql`l.severity <> 'INFO'::"AuditSeverity"`);
  else if (input.severity) clauses.push(Prisma.sql`l.severity = ${input.severity}::"AuditSeverity"`);
  if (input.actorId) clauses.push(Prisma.sql`l."actorId" = ${input.actorId}`);
  if (input.actorType) clauses.push(Prisma.sql`l."actorType" = ${input.actorType}::"ActorType"`);
  // A search without a start reaches back a bounded time, so the createdAt indexes bound what it reads.
  const from = input.from ?? (input.search ? new Date(Date.now() - AUDIT_SEARCH_DEFAULT_DAYS * DAY_MS) : undefined);
  if (from) clauses.push(Prisma.sql`l."createdAt" >= ${from}`);
  if (input.to) clauses.push(Prisma.sql`l."createdAt" <= ${input.to}`);
  if (input.search) {
    const pattern = `%${escapeLikeLiteral(input.search)}%`;
    const matches = [
      Prisma.sql`l.action ILIKE ${pattern}`,
      Prisma.sql`EXISTS (SELECT 1 FROM "User" u WHERE u.id = l."actorId"
        AND (u.username ILIKE ${pattern} OR u."displayName" ILIKE ${pattern}))`,
      // Every field the record shows: an address, a server's name, a file, the start of a command. One ILIKE over
      // the whole detail text first rules out nearly every row before its fields are read (a tenth of the time on
      // a month of records); it reads a term the same only when JSON writes it unchanged.
      Prisma.sql`(${/["\\\u0000-\u001f]/.test(input.search) ? Prisma.empty : Prisma.sql`(l.detail::text ILIKE ${pattern} OR starts_with(l.action, 'download.')) AND`}
        EXISTS (SELECT 1 FROM jsonb_each_text(CASE jsonb_typeof(l.detail) WHEN 'object' THEN l.detail ELSE '{}'::jsonb END)
        AS field(key, value) WHERE ${searchableAuditValue} ILIKE ${pattern} AND ${searchableDetailField(input.session)}))`,
    ];
    const type = normalizeActorTypeSearch(input.search);
    if (type) matches.push(Prisma.sql`l."actorType" = ${type}::"ActorType"`);
    clauses.push(Prisma.sql`(${Prisma.join(matches, " OR ")})`);
  }
  return Prisma.join(clauses, " AND ");
}

// The id breaks ties across pages, including bursts with the same timestamp.
function auditOrderBy({ sort, direction }: ListAuditLogsInput) {
  const dir = direction === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  if (sort === "actor") return Prisma.sql`actor.username ${dir}, l."createdAt" DESC, l.id DESC`;
  if (sort === "action") return Prisma.sql`l.action ${dir}, l."createdAt" DESC, l.id DESC`;
  return Prisma.sql`l."createdAt" ${dir}, l.id ${dir}`;
}

async function readEntries(input: ListAuditLogsInput, where: Prisma.Sql, limit: Prisma.Sql) {
  const rows = await prisma.$queryRaw<AuditLogEntry[]>(Prisma.sql`
    SELECT l.*, CASE WHEN actor.id IS NOT NULL THEN
      jsonb_build_object('username', actor.username, 'displayName', actor."displayName") END AS actor
    FROM audit_logs l LEFT JOIN "User" actor ON actor.id = l."actorId"
    WHERE ${where} ORDER BY ${auditOrderBy(input)} ${limit}`);
  const entries = rows.map(projectDownloadAuditEntry).map(projectPlaybookAuditEntry).map(projectCommandRunEntry);
  return input.session ? redactHiddenCommandTitles(entries, input.session) : entries;
}

export async function listAuditLogs(
  input: ListAuditLogsInput = {},
): Promise<AuditLogListResult> {
  const page = Math.max(1, input.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, input.pageSize ?? 50));
  const where = buildAuditWhere(input);

  const [logs, [count]] = await Promise.all([
    readEntries(input, where, Prisma.sql`LIMIT ${pageSize} OFFSET ${paginationOffset(page, pageSize)}`),
    prisma.$queryRaw<{ total: number }[]>(Prisma.sql`SELECT count(*)::int AS total FROM audit_logs l WHERE ${where}`),
  ]);
  const total = count!.total;
  return { logs, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
}

export { AUDIT_EXPORT_MAX_ROWS };
/** Ids read per query while an export takes its snapshot: two short columns, so many at once. */
const EXPORT_KEY_BATCH = 5_000;
/** Whole entries (details included) read per batch while an export streams. */
export const AUDIT_EXPORT_ROW_BATCH = 1_000;
type ExportKey = { createdAt: Date; id: string };

/**
 * An export of what matched at one moment, streamed a batch at a time.
 *
 * The set is fixed first: one snapshot reads only the ids of up to AUDIT_EXPORT_MAX_ROWS matching entries (and
 * one more, to know whether there were more), by keyset pages, and releases its connection. The entries
 * themselves are read AUDIT_EXPORT_ROW_BATCH at a time as the response is written, so one batch of details is in
 * memory at once: all 50,000 entries used to be held, details and all, until the last byte had been sent. An
 * entry committed after the snapshot is not in it, wherever its time sorts; one that retention removed meanwhile
 * is left out.
 */
export async function prepareAuditExport(input: Omit<ListAuditLogsInput, "page" | "pageSize">, signal?: AbortSignal) {
  const where = buildAuditWhere(input);
  const { ids, truncated } = await prisma.$transaction(async (tx) => {
    const ids: string[] = [];
    let cursor: ExportKey | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const remaining = AUDIT_EXPORT_MAX_ROWS - ids.length;
      const take = Math.min(EXPORT_KEY_BATCH, remaining + 1);
      const boundary: Prisma.Sql = cursor
        ? Prisma.sql`AND (l."createdAt", l.id) < (${cursor.createdAt}, ${cursor.id})`
        : Prisma.empty;
      const keys: ExportKey[] = await tx.$queryRaw(Prisma.sql`
        SELECT l.id, l."createdAt" FROM audit_logs l WHERE ${where} ${boundary}
        ORDER BY l."createdAt" DESC, l.id DESC LIMIT ${take}`);
      if (keys.length > remaining) {
        ids.push(...keys.slice(0, remaining).map((key) => key.id));
        return { ids, truncated: true };
      }
      ids.push(...keys.map((key) => key.id));
      if (keys.length < take) return { ids, truncated: false };
      cursor = keys.at(-1);
    }
  }, { isolationLevel: "RepeatableRead", timeout: 60_000 });
  async function* batches() {
    for (let start = 0; start < ids.length; start += AUDIT_EXPORT_ROW_BATCH) {
      signal?.throwIfAborted();
      const batch = ids.slice(start, start + AUDIT_EXPORT_ROW_BATCH);
      const page = await readEntries({ session: input.session }, Prisma.sql`${where} AND l.id IN (${Prisma.join(batch)})`, Prisma.empty);
      if (page.length) yield page;
    }
  }
  return { batches: batches(), truncated, count: ids.length };
}

/**
 * A command run's record kept how it ended as an English sentence until it kept a code and numbers (which its page
 * words): such a sentence is said in the reader's language. What is stored stays as it is.
 */
function projectCommandRunEntry<T extends { action: string; detail: Prisma.JsonValue }>(row: T): T {
  const detail = row.detail;
  if (!row.action.startsWith(COMMAND_EXECUTION + ".") || !detail || typeof detail !== "object" || Array.isArray(detail)
    || typeof detail.summary !== "string") return row;
  const summary = localizeStoredSentence(detail.summary);
  return summary === detail.summary ? row : { ...row, detail: { ...detail, summary } };
}

/**
 * Actions the audit overview counts as high-risk. A submitted command counts when it was of high or critical risk
 * (its record is a warning or critical); a full export hands out every secret of the platform.
 */
export const HIGH_RISK_AUDIT_ACTIONS = [
  COMMAND_SUBMISSION, "storage.file_delete", "storage.file_agent_fences_resolved", "server.agent_handover_staged",
  "server.delete", "user.permission_update", "identity_template.update", "team.member.set", "docker.container.restart",
  "docker.container.remove", "docker.container.stop", "api_token.create", "system.export.full",
] as const;

export async function getAuditStats(
  session?: SessionScope | null,
): Promise<{
  bySeverity: Record<string, number>;
  byAction: Record<string, number>;
  /** Every high-risk action's count: byAction holds the top 20 only. */
  highRiskByAction: Record<string, number>;
  recentCount: number;
  total: number;
}> {
  // Customer accounts can lose access to one server between any two requests.
  if (session && !isGlobalTeamManager(session)) return computeAuditStats(session);
  const cacheKey = session?.currentTeamId ?? "";
  const cached = auditStatsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < AUDIT_STATS_CACHE_MS) return cached.value;
  const value = await computeAuditStats(session);
  if (auditStatsCache.size >= 100) auditStatsCache.delete(auditStatsCache.keys().next().value!);
  auditStatsCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

const AUDIT_STATS_CACHE_MS = 60_000;
const auditStatsCache = new Map<string, { at: number; value: Awaited<ReturnType<typeof getAuditStats>> }>();

async function computeAuditStats(session?: SessionScope | null) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  // One pass over the visible rows, including high-risk actions outside the top twenty.
  const groups = await prisma.$queryRaw<{ action: string; severity: string; count: number; recent: number }[]>(Prisma.sql`
    SELECT l.action, l.severity, count(*)::int AS count,
      (count(*) FILTER (WHERE l."createdAt" >= ${since}))::int AS recent
    FROM audit_logs l WHERE ${auditScope(session)} GROUP BY l.action, l.severity`);
  const bySeverity: Record<string, number> = {};
  const byAction = new Map<string, number>();
  const highRiskByAction: Record<string, number> = {};
  let total = 0;
  let recentCount = 0;
  for (const group of groups) {
    total += group.count;
    recentCount += group.recent;
    bySeverity[group.severity] = (bySeverity[group.severity] ?? 0) + group.count;
    byAction.set(group.action, (byAction.get(group.action) ?? 0) + group.count);
    const family = group.action.startsWith(COMMAND_EXECUTION + ".") ? COMMAND_EXECUTION : group.action;
    const highRisk = family !== COMMAND_SUBMISSION || group.severity !== "INFO";
    if (highRisk && HIGH_RISK_AUDIT_ACTIONS.some(action => action === family)) {
      highRiskByAction[family] = (highRiskByAction[family] ?? 0) + group.count;
    }
  }
  const topActions = [...byAction].sort((a, b) => b[1] - a[1]).slice(0, 20);
  return { bySeverity, byAction: Object.fromEntries(topActions), highRiskByAction, recentCount, total };
}
