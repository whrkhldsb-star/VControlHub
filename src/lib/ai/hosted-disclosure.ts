/**
 * One action-aware disclosure predicate for AI hosted actions, and the authorization dependencies of everything
 * the model was shown.
 *
 * - Inventory and traffic queries need read access. A diagnosis that includes managed containers also
 *   needs connect access, just like the original query. For remote work and proposals, the
 *   stored output, config preview, command and targets need BOTH a read grant and a connect grant on each
 *   target, in the action's customer. Live chat, conversation history, pending cards, polling, output tails and
 *   decision responses all use this predicate, so revoking a per-server connect grant revokes every stored copy.
 * - An assistant reply can quote any tool result, knowledge excerpt or earlier reply that was in its context.
 *   Those sources are its disclosure dependencies: they are recorded with the reply and every later read (or
 *   replay to the provider) re-checks them against the viewer's current grants.
 * - Stored scheduled-task and command-template listings are re-projected for the current viewer, so a body or
 *   last result the viewer may no longer read is withheld on replay too.
 */
import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, activeCustomerTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { prisma } from "@/lib/db";
import { projectScheduledTask } from "@/lib/scheduled-task/visibility";
import { isRecord } from "@/lib/type-guards";
import { activityReadScope, allowsAnyLiveTeamForAction, missingHostedPermission, type HostedActionSession } from "./hosted-helpers";
import { collectHostedActionServerIds, visibleTrafficSummary } from "./hosted-snapshot";
import { getToolByActionType } from "./hosted-tools";
import {
  type DisclosureCapability,
  type DisclosedServerDependency,
  type ListingBody,
  type DisclosureDependencies,
  emptyDisclosureDependencies,
  mergeDisclosureDependencies,
  decodeAssistantDisclosure,
} from "./disclosure-dependencies";

export {
  type DisclosureCapability,
  type DisclosedServerDependency,
  type DisclosureDependencies,
  MAX_RECORDED_DISCLOSURE_SOURCES,
  emptyDisclosureDependencies,
  hasDisclosureDependencies,
  mergeDisclosureDependencies,
  encodeAssistantDisclosure,
  decodeAssistantDisclosure,
} from "./disclosure-dependencies";

/** The grant a viewer needs on every target of an action to see what the action disclosed (its tool says). */
export function disclosureCapabilityForAction(actionType: string, result?: string | null): DisclosureCapability {
  if (actionType === "get_server_diagnosis" && result && listContainer(parseJsonObject(result) ?? {}, "containers")) {
    return "connect";
  }
  return getToolByActionType(actionType)?.discloses ?? "connect";
}

export type ServerDisclosureGrants = {
  /** Servers the viewer may read, by id, with their current customer. */
  read: ReadonlyMap<string, string | null>;
  /** Servers the viewer may read AND connect to. */
  connect: ReadonlyMap<string, string | null>;
};

type ServerGrantDb = Pick<Prisma.TransactionClient, "server">;

function teamScope(session: HostedActionSession): TeamSession {
  return { ...session, currentTeamId: session.currentTeamId ?? null };
}

function findServerRows(db: ServerGrantDb, where: Prisma.ServerWhereInput): Promise<Array<{ id: string; teamId: string | null }>> {
  return db.server.findMany({ where, select: { id: true, teamId: true } });
}

/** The viewer's current read and connect grants on the named servers (one or two scoped queries). */
export async function loadServerDisclosureGrants(
  session: HostedActionSession,
  serverIds: Iterable<string>,
  db: ServerGrantDb = prisma,
): Promise<ServerDisclosureGrants> {
  const ids = [...new Set([...serverIds].filter((id): id is string => typeof id === "string" && id.length > 0))];
  const read = new Map<string, string | null>();
  const connect = new Map<string, string | null>();
  if (ids.length === 0 || !sessionHasPermission(session, "server:read")) return { read, connect };
  const scope = teamScope(session);
  const readWhere = serverTeamWhere(scope);
  const connectWhere = serverTeamWhere(scope, "connect");
  for (const row of await findServerRows(db, { id: { in: ids }, AND: [readWhere] })) read.set(row.id, row.teamId ?? null);
  if (JSON.stringify(readWhere) === JSON.stringify(connectWhere)) {
    for (const [id, team] of read) connect.set(id, team);
  } else {
    for (const row of await findServerRows(db, { id: { in: ids }, AND: [readWhere, connectWhere] })) {
      if (read.has(row.id)) connect.set(row.id, row.teamId ?? null);
    }
  }
  return { read, connect };
}

/** Deleted servers are looked up one by one: more unreadable ids than this are not examined (none counts as deleted). */
const MAX_DELETION_PROBES = 50;

/**
 * Servers among `ids` that no longer exist at all. A deleted server is not a revoked grant: nobody can read it
 * any more, and nothing can be asked of it. Each id is read by its primary key, outside the viewer's scope (the
 * answer is only "is there still such a row"), and it is only ever used to stop a deletion from withholding what
 * was generated in LATER turns. Anything that is not a clear "no such row" (a failed read) leaves the server counted
 * as existing: unknown is never taken for deleted.
 */
export async function loadDeletedServerIds(ids: Iterable<string>, db: ServerGrantDb = prisma): Promise<Set<string>> {
  const wanted = [...new Set([...ids].filter((id): id is string => typeof id === "string" && id.length > 0))];
  const deleted = new Set<string>();
  if (wanted.length === 0 || wanted.length > MAX_DELETION_PROBES) return deleted;
  await Promise.all(wanted.map(async (id) => {
    try {
      const row = await db.server.findUnique({ where: { id }, select: { id: true } });
      if (row === null) deleted.add(id);
    } catch {
      // Unknown: counted as existing.
    }
  }));
  return deleted;
}

export type DisclosableAction = {
  actionType: string;
  teamId: string | null;
  serverId: string | null;
  params: string;
  result?: string | null;
  targetServerIds?: string[];
  message?: AssistantOrigin | null;
};

export type ActionDisclosure = {
  /** Targets of the action the viewer may currently see it for. */
  visible: Set<string>;
  /** The viewer may read this kind of action at all. */
  allowed: boolean;
  /** Every target (and, for traffic, every contributing server) is visible: nothing has to be withheld. */
  allVisible: boolean;
  /** Originating context or a protected body is withheld, including any linked command DTO. */
  sourceHidden?: true;
};

/** The shared predicate: what of this action the viewer may see now. */
export function actionDisclosure(
  session: HostedActionSession,
  grants: ServerDisclosureGrants,
  action: DisclosableAction,
): ActionDisclosure {
  const ids = collectHostedActionServerIds(action);
  const bodyVisible = cardBodyVisible(action, session);
  const allowed = !missingHostedPermission(session, action.actionType) && bodyVisible;
  const capable = grants[disclosureCapabilityForAction(action.actionType, action.result)];
  const anyTeam = allowsAnyLiveTeamForAction(session, action.actionType, action.teamId);
  const visible = new Set(
    allowed && sessionHasPermission(session, "server:read")
      ? ids.filter((id) => capable.has(id) && (anyTeam || capable.get(id) === action.teamId))
      : [],
  );
  const allVisible = allowed && ids.every((id) => visible.has(id)) &&
    (action.actionType !== "query_traffic" || visibleTrafficSummary(action.result, visible, action.actionType));
  return { visible, allowed, allVisible, ...(!bodyVisible && { sourceHidden: true as const }) };
}

/**
 * True when the only reason the viewer cannot see an action is that servers it names were deleted: the viewer may
 * read this kind of action, and every target that still exists is visible to them. Such an action stays withheld
 * itself (there is no server to check a grant against), but it no longer withholds replies of later turns.
 */
export function sourceOnlyLostToDeletion(
  session: HostedActionSession,
  grants: ServerDisclosureGrants,
  action: DisclosableAction,
  deleted: ReadonlySet<string>,
): boolean {
  if (deleted.size === 0) return false;
  const ids = collectHostedActionServerIds(action);
  if (!ids.some((id) => deleted.has(id))) return false;
  const disclosure = actionDisclosure(session, grants, action);
  return disclosure.allowed && ids.every((id) => disclosure.visible.has(id) || deleted.has(id));
}

/** Convenience for one action: load the grants it needs and apply the predicate. */
export async function loadActionDisclosure(
  session: HostedActionSession,
  action: DisclosableAction,
  db: DependencyDb = prisma,
): Promise<ActionDisclosure> {
  const [grants, [sourcesVisible]] = await Promise.all([
    loadServerDisclosureGrants(session, collectHostedActionServerIds(action), db),
    evaluateDisclosureDependencies(session, [cardSourceDependencies(action)], db),
  ]);
  return sourcesVisible ? actionDisclosure(session, grants, action) : { allowed: false, allVisible: false, visible: new Set(), sourceHidden: true };
}

export function serverDependencyVisible(grants: ServerDisclosureGrants, server: DisclosedServerDependency): boolean {
  const map = server.capability === "connect" ? grants.connect : grants.read;
  return map.has(server.id) && map.get(server.id) === server.teamId;
}

export const ASSISTANT_ORIGIN_SELECT = { disclosure: true, content: true, reasoningContent: true, toolCalls: true } as const;
type AssistantOrigin = Partial<Record<keyof typeof ASSISTANT_ORIGIN_SELECT, string | null>>;

/** compat(remove by 2027-06-30): replies saved before their sources were recorded. Even without a hosted search, automatic retrieval could have supplied free-form prose, reasoning or arguments. */
export function legacyAssistantCouldQuote(origin: AssistantOrigin): boolean {
  if (origin.content || origin.reasoningContent || origin.content === undefined) return true;
  try {
    const calls: unknown = JSON.parse(origin.toolCalls ?? "[]");
    return !Array.isArray(calls) || calls.some(call => {
      const args = typeof call?.function?.arguments === "string" ? parseJsonObject(call.function.arguments) : null;
      return !args || Object.keys(args).length > 0;
    });
  } catch { return true; }
}

/** The fields of a hosted action the predicate reads. */
export const DISCLOSURE_ACTION_SELECT = {
  id: true,
  conversationId: true,
  messageId: true,
  toolCallId: true,
  actionType: true,
  teamId: true,
  serverId: true,
  targetServerIds: true,
  params: true,
  result: true,
  message: { select: ASSISTANT_ORIGIN_SELECT },
} as const;

export type DisclosureActionRow = DisclosableAction & {
  id: string;
  conversationId?: string;
  messageId?: string;
  toolCallId?: string | null;
};

type DependencyDb = Pick<Prisma.TransactionClient, "server" | "aiHostedAction" | "knowledgeBase">;

/** Knowledge bases a search_knowledge result came from (recorded on each hit). */
export function knowledgeBasesOfAction(action: { actionType: string; result?: string | null }): string[] | null {
  if (action.actionType !== "search_knowledge") return [];
  if (!action.result) return null;
  try {
    const parsed: unknown = JSON.parse(action.result);
    const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    const data = record.data && typeof record.data === "object" && !Array.isArray(record.data) ? record.data as Record<string, unknown> : record;
    if (!Array.isArray(data.hits)) return null;
    const ids = new Set<string>();
    for (const hit of data.hits) {
      const id = hit && typeof hit === "object" ? (hit as Record<string, unknown>).knowledgeBaseId : undefined;
      if (typeof id !== "string" || !id.trim()) return null;
      ids.add(id);
    }
    return [...ids];
  } catch {
    return null;
  }
}

/** The parent FK binds even pre-upgrade cards to the reply that supplied their arguments. Never expose its envelope. */
export function cardSourceDependencies(action: DisclosableAction): DisclosureDependencies {
  const bases = knowledgeBasesOfAction(action);
  const origin = decodeAssistantDisclosure(action.message?.disclosure);
  return mergeDisclosureDependencies(origin, { ...emptyDisclosureDependencies(), knowledgeBases: bases ?? [],
    ...(bases === null || (action.message && !origin && legacyAssistantCouldQuote(action.message)) ? { unbounded: true } : {}) });
}

export function cardBodyVisible(action: Pick<DisclosableAction, "actionType" | "params">, session: HostedActionSession): boolean {
  const current = activityReadScope(action.actionType, session);
  if (current) {
    const receipt = parseJsonObject(action.params)?.readScope;
    if (!isRecord(receipt)) return false;
    return receipt.userId === current.userId && receipt.teamId === current.teamId &&
      (receipt.admin === false || (receipt.admin === true && current.admin)) && Array.isArray(receipt.grants) &&
      receipt.grants.every((permission) => current.grants.includes(permission));
  }
  if (action.actionType !== "create_automation_task" && action.actionType !== "run_playbook") return true;
  const params = parseJsonObject(action.params);
  if (!params) return false;
  if (action.actionType === "run_playbook") {
    const steps = params.reviewSteps;
    if (!Array.isArray(steps)) return true;
    return !steps.some(step => step?.name !== undefined) || (sessionHasPermission(session, "playbook:read") &&
      (!steps.some(step => step?.type === "run_command") || sessionHasPermission(session, "command:execute") || sessionHasPermission(session, "command:approve")));
  }
  if (!params.templateId && !params.templateName) return true;
  const source = params.templateBodySource as { isBuiltin?: boolean; createdById?: string | null } | undefined;
  // compat(remove by 2027-06-30): template cards proposed before 2026-12-03 name no template author; they fail closed (an approver reads the body).
  return canReadTemplateBody({ isBuiltin: source?.isBuiltin === true, createdById: typeof source?.createdById === "string" ? source.createdById : null }, session);
}

/** Knowledge bases the viewer may currently read (team scope, live customer). */
export async function loadVisibleKnowledgeBases(
  session: HostedActionSession,
  ids: Iterable<string>,
  db: DependencyDb = prisma,
): Promise<Set<string>> {
  const wanted = [...new Set([...ids].filter(Boolean))];
  if (wanted.length === 0) return new Set();
  if (!sessionHasPermission(session, "ai:chat")) return new Set();
  const rows = await db.knowledgeBase.findMany({
    where: { id: { in: wanted }, teamId: { not: null }, ...activeCustomerTeamWhere(teamScope(session)) },
    select: { id: true },
  });
  return new Set(rows.map((row) => row.id));
}

/**
 * Evaluate many dependency sets at once (one action query, one or two server queries, one knowledge query).
 * `known` supplies actions already loaded by the caller. An unbounded set is reported as not visible: the caller
 * applies its own fail-closed rule for those.
 */
export async function evaluateDisclosureDependencies(
  session: HostedActionSession,
  list: readonly DisclosureDependencies[],
  db: DependencyDb = prisma,
  known: ReadonlyMap<string, DisclosureActionRow> = new Map(),
): Promise<boolean[]> {
  const actionIds = new Set<string>();
  for (const deps of list) for (const id of deps.actions) actionIds.add(id);
  const actions = new Map<string, DisclosureActionRow>();
  const origins = new Map<string, DisclosureDependencies>();
  let frontier = [...actionIds];
  while (frontier.length) {
    const missing = frontier.filter(id => !known.has(id));
    if (missing.length) {
      const rows = await db.aiHostedAction.findMany({ where: { id: { in: missing } }, select: DISCLOSURE_ACTION_SELECT });
      for (const row of rows) actions.set(row.id, row);
    }
    const next: string[] = [];
    for (const id of frontier) {
      const row = known.get(id) ?? actions.get(id);
      if (!row) continue;
      actions.set(id, row);
      const deps = cardSourceDependencies(row);
      origins.set(id, deps);
      for (const source of deps.actions) if (!actionIds.has(source)) { actionIds.add(source); next.push(source); }
    }
    frontier = next;
  }
  const serverIds = new Set<string>();
  const knowledgeIds = new Set<string>();
  for (const action of actions.values()) {
    for (const id of collectHostedActionServerIds(action)) serverIds.add(id);
  }
  for (const deps of [...list, ...origins.values()]) {
    for (const server of deps.servers) serverIds.add(server.id);
    for (const id of deps.knowledgeBases) knowledgeIds.add(id);
  }
  const [grants, knowledge] = await Promise.all([loadServerDisclosureGrants(session, serverIds, db), loadVisibleKnowledgeBases(session, knowledgeIds, db)]);
  // These are sources (what a reply or a card was generated from), never the thing shown itself: one lost only
  // because its server was deleted does not withhold what came after it. A revoked grant still does.
  const unreadable = [...serverIds].filter((id) => !grants.read.has(id));
  const deleted = unreadable.length ? await loadDeletedServerIds(unreadable, db).catch(() => new Set<string>()) : new Set<string>();
  const actionVisible = new Map<string, boolean>();
  const fullListingVisible = new Map<string, boolean>();
  for (const [id, action] of actions) {
    fullListingVisible.set(id, listingFieldsStillVisible(action, session));
  }
  const visible = (deps: DisclosureDependencies): boolean => !deps.unbounded &&
    listingBodiesVisible(deps, session) &&
    deps.actions.every((id) => visibleAction(id) && (fullListingVisible.get(id) === true || deps.projectedListings?.includes(id))) &&
    deps.servers.every((server) => deleted.has(server.id) || (sessionHasPermission(session, "server:read") && serverDependencyVisible(grants, server))) &&
    deps.knowledgeBases.every((id) => knowledge.has(id));
  function visibleAction(id: string): boolean {
    if (actionVisible.has(id)) return actionVisible.get(id)!;
    const row = actions.get(id);
    actionVisible.set(id, false); // A malformed dependency cycle cannot establish visibility.
    const ok = Boolean(row && (actionDisclosure(session, grants, row).allVisible || sourceOnlyLostToDeletion(session, grants, row, deleted)) && visible(origins.get(id)!));
    actionVisible.set(id, ok);
    return ok;
  }
  return list.map(visible);
}

/* ── Stored listing re-projection ───────────────────────────────────── */

type Viewer = HostedActionSession;

/** A stored JSON object, or null for text that is not JSON or not an object, which callers tell apart from an empty object. */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try { const parsed: unknown = JSON.parse(raw); return isRecord(parsed) ? parsed : null; } catch { return null; }
}

function listContainer(record: Record<string, unknown>, key: string): { holder: Record<string, unknown>; nested: boolean } | null {
  if (Array.isArray(record[key])) return { holder: record, nested: false };
  const data = record.data;
  if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray((data as Record<string, unknown>)[key])) {
    return { holder: data as Record<string, unknown>, nested: true };
  }
  return null;
}

function ownerOf(entry: Record<string, unknown>): string | null {
  return typeof entry.createdById === "string" ? entry.createdById : null;
}

function bodyVisible([kind, owner]: ListingBody, viewer: Viewer) {
  return kind === "template" ? canReadTemplateBody({ createdById: owner }, viewer) : projectScheduledTask({
    createdById: owner, command: "", reason: null, plan: null, verificationCommand: null, rollbackCommand: null, lastResult: "probe",
  }, teamScope(viewer)).lastResult !== null;
}

export function listingBodiesVisible(deps: DisclosureDependencies, viewer: Viewer) {
  return (deps.listingBodies ?? []).every(body => bodyVisible(body, viewer));
}

/** Compute receipts from the exact listing sent to the provider, after masking inaccessible rows. */
export function replayedListing(actionType: string, raw: string, actionId: string): DisclosureDependencies | undefined {
  const kind = actionType === "list_command_templates" ? "template" : actionType === "list_scheduled_tasks" ? "task" : null;
  if (!kind) return;
  const key = kind === "template" ? "templates" : "tasks";
  const entries = listContainer(parseJsonObject(raw) ?? {}, key)?.holder[key];
  if (!Array.isArray(entries)) return { ...emptyDisclosureDependencies(), unbounded: true };
  const bodies: ListingBody[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ...emptyDisclosureDependencies(), unbounded: true };
    if (kind === "task" ? Boolean(entry.lastResult) : entry.isBuiltin !== true && (entry.command || entry.rollbackCommand)) bodies.push([kind, ownerOf(entry)]);
  }
  return { ...emptyDisclosureDependencies(), actions: [actionId], projectedListings: [actionId], listingBodies: bodies };
}

/** The stored listing is the original disclosure receipt: only a nonempty protected field needs its body grant. */
export function listingFieldsStillVisible(action: Pick<DisclosableAction, "actionType" | "result">, viewer: Viewer): boolean {
  if (!["list_scheduled_tasks", "list_command_templates"].includes(action.actionType)) return true;
  if (!action.result) return false;
  const original = parseJsonObject(action.result);
  if (!original) return false;
  return reprojectStoredQueryResult(action.actionType, action.result, viewer) === JSON.stringify(original);
}

/**
 * Re-project a stored `list_scheduled_tasks` / `list_command_templates` result (the action's result or its tool
 * reply) for the viewer reading it now: a template body or a task's last result the viewer may not read is
 * blanked, as the listing itself does. compat(remove by 2027-06-30): entries listed before 2026-12-01 name no owner and fail closed.
 */
export function reprojectStoredQueryResult(actionType: string, raw: string | null | undefined, viewer: Viewer): string | null | undefined {
  if (!raw || (actionType !== "list_scheduled_tasks" && actionType !== "list_command_templates")) return raw;
  const record = parseJsonObject(raw);
  const redacted = JSON.stringify({ redacted: true, data: null });
  if (!record) return redacted;
  const key = actionType === "list_scheduled_tasks" ? "tasks" : "templates";
  const container = listContainer(record, key);
  if (!container || (container.holder[key] as unknown[]).some(item => !item || typeof item !== "object" || Array.isArray(item))) return redacted;
  const entries = (container.holder[key] as unknown[]).map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const entry = item as Record<string, unknown>;
    if (actionType === "list_scheduled_tasks") {
      // The listing's own rule, applied to a probe: it blanks the last result of a task the viewer may not read.
      const readable = bodyVisible(["task", ownerOf(entry)], viewer);
      return readable || entry.lastResult === null || entry.lastResult === undefined ? entry : { ...entry, lastResult: null };
    }
    const readable = entry.isBuiltin === true || bodyVisible(["template", ownerOf(entry)], viewer);
    return readable || (!entry.command && !entry.rollbackCommand) ? entry : { ...entry, command: "", rollbackCommand: null };
  });
  const holder = { ...container.holder, [key]: entries };
  return JSON.stringify(container.nested ? { ...record, data: holder } : holder);
}
