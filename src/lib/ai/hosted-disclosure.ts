/**
 * One action-aware disclosure predicate for AI hosted actions, and the authorization dependencies of everything
 * the model was shown.
 *
 * - Inventory and traffic queries (`list_servers`, `query_traffic`) disclose what the server list shows: a
 *   server-read grant is enough. Every other action read remote state, ran on the server or proposed to: its
 *   stored output, config preview, command and targets need BOTH a read grant and a connect grant on each
 *   target, in the action's customer. Live chat, conversation history, pending cards, polling, output tails and
 *   decision responses all use this predicate, so revoking a per-server connect grant revokes every stored copy.
 * - An assistant reply can quote any tool result, knowledge excerpt or earlier reply that was in its context.
 *   Those sources are its disclosure dependencies: they are recorded with the reply and every later read (or
 *   replay to the provider) re-checks them against the viewer's current grants.
 * - Stored scheduled-task and command-template listings are re-projected for the current viewer, so a body or
 *   last result the viewer may no longer read is withheld on replay too.
 */
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, teamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { prisma } from "@/lib/db";
import { projectScheduledTask } from "@/lib/scheduled-task/visibility";

import { allowsAnyLiveTeamForAction, missingHostedPermission, type HostedActionSession } from "./hosted-helpers";
import { collectHostedActionServerIds, visibleTrafficSummary } from "./hosted-snapshot";

export type DisclosureCapability = "read" | "connect";

const INVENTORY_ACTIONS = new Set(["list_servers", "query_traffic"]);

/** The grant a viewer needs on every target of an action to see what the action disclosed. */
export function disclosureCapabilityForAction(actionType: string): DisclosureCapability {
  return INVENTORY_ACTIONS.has(actionType) ? "read" : "connect";
}

export type ServerDisclosureGrants = {
  /** Servers the viewer may read, by id, with their current customer. */
  read: ReadonlyMap<string, string | null>;
  /** Servers the viewer may read AND connect to. */
  connect: ReadonlyMap<string, string | null>;
};

type ServerGrantDb = {
  server?: { findMany?: (args: never) => Promise<unknown> };
};

function teamScope(session: HostedActionSession): TeamSession {
  return { ...session, currentTeamId: session.currentTeamId ?? null };
}

async function findServerRows(db: ServerGrantDb, where: Record<string, unknown>): Promise<Array<{ id: string; teamId: string | null }>> {
  const findMany = db.server?.findMany as undefined | ((args: unknown) => Promise<unknown>);
  if (typeof findMany !== "function") return [];
  const rows = await findMany.call(db.server, { where, select: { id: true, teamId: true } });
  return Array.isArray(rows) ? (rows as Array<{ id: string; teamId: string | null }>) : [];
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

export type DisclosableAction = {
  actionType: string;
  teamId: string | null;
  serverId: string | null;
  params: string;
  result?: string | null;
  targetServerIds?: string[];
};

export type ActionDisclosure = {
  /** Targets of the action the viewer may currently see it for. */
  visible: Set<string>;
  /** The viewer may read this kind of action at all. */
  allowed: boolean;
  /** Every target (and, for traffic, every contributing server) is visible: nothing has to be withheld. */
  allVisible: boolean;
};

/** The shared predicate: what of this action the viewer may see now. */
export function actionDisclosure(
  session: HostedActionSession,
  grants: ServerDisclosureGrants,
  action: DisclosableAction,
): ActionDisclosure {
  const ids = collectHostedActionServerIds(action);
  const allowed = !missingHostedPermission(session, action.actionType);
  const capable = disclosureCapabilityForAction(action.actionType) === "connect" ? grants.connect : grants.read;
  const anyTeam = allowsAnyLiveTeamForAction(session, action.actionType, action.teamId);
  const visible = new Set(
    allowed && sessionHasPermission(session, "server:read")
      ? ids.filter((id) => capable.has(id) && (anyTeam || capable.get(id) === action.teamId))
      : [],
  );
  const allVisible = allowed && ids.every((id) => visible.has(id)) &&
    (action.actionType !== "query_traffic" || visibleTrafficSummary(action.result, visible, action.actionType));
  return { visible, allowed, allVisible };
}

/** Convenience for one action: load the grants it needs and apply the predicate. */
export async function loadActionDisclosure(
  session: HostedActionSession,
  action: DisclosableAction,
  db: ServerGrantDb = prisma,
): Promise<ActionDisclosure> {
  const grants = await loadServerDisclosureGrants(session, collectHostedActionServerIds(action), db);
  return actionDisclosure(session, grants, action);
}

/** A server named by an unbound tool error, with the grant its disclosure needs. */
export type DisclosedServerDependency = { id: string; teamId: string | null; capability: DisclosureCapability };

export function serverDependencyVisible(grants: ServerDisclosureGrants, server: DisclosedServerDependency): boolean {
  const map = server.capability === "connect" ? grants.connect : grants.read;
  return map.has(server.id) && map.get(server.id) === server.teamId;
}

/* ── Disclosure dependencies of model context ───────────────────────── */

export type DisclosureDependencies = {
  /** Hosted actions whose stored output, errors or proposal were in the model's context. */
  actions: string[];
  /** Servers named by unbound tool errors (inventory or remote-probe facts). */
  servers: DisclosedServerDependency[];
  /** Knowledge bases whose excerpts were in the model's context. */
  knowledgeBases: string[];
  /** The sources could not be recorded (legacy history, or too many): it depends on everything before it. */
  unbounded?: boolean;
};

/** More sources than this and a reply is recorded as depending on everything before it. */
export const MAX_RECORDED_DISCLOSURE_SOURCES = 2_000;

export function emptyDisclosureDependencies(): DisclosureDependencies {
  return { actions: [], servers: [], knowledgeBases: [] };
}

export function hasDisclosureDependencies(deps: DisclosureDependencies): boolean {
  return Boolean(deps.unbounded) || deps.actions.length > 0 || deps.servers.length > 0 || deps.knowledgeBases.length > 0;
}

export function mergeDisclosureDependencies(...list: Array<DisclosureDependencies | null | undefined>): DisclosureDependencies {
  const actions = new Set<string>();
  const servers = new Map<string, DisclosedServerDependency>();
  const knowledgeBases = new Set<string>();
  let unbounded = false;
  for (const deps of list) {
    if (!deps) continue;
    unbounded ||= Boolean(deps.unbounded);
    for (const id of deps.actions) actions.add(id);
    for (const server of deps.servers) {
      const key = JSON.stringify([server.id, server.teamId]);
      const known = servers.get(key);
      // Connect is the stricter requirement: keep it once any source needed it.
      if (!known || (known.capability === "read" && server.capability === "connect")) servers.set(key, server);
    }
    for (const id of deps.knowledgeBases) knowledgeBases.add(id);
  }
  const merged: DisclosureDependencies = { actions: [...actions], servers: [...servers.values()], knowledgeBases: [...knowledgeBases] };
  // Too many sources to record: depends on everything before it (the recorded envelope keeps only the flag).
  if (merged.actions.length + merged.servers.length + merged.knowledgeBases.length > MAX_RECORDED_DISCLOSURE_SOURCES) {
    return { ...emptyDisclosureDependencies(), unbounded: true };
  }
  // The known sources stay listed next to the flag: a live re-check still verifies each of them.
  return unbounded ? { ...merged, unbounded: true } : merged;
}

/**
 * Assistant rows never carry images, so their `imageUrls` column holds the disclosure envelope of the reply: a
 * JSON object (never an array, so every image reader — the history builder, the serializer, the page — sees no
 * images). Legacy assistant rows hold "[]" and have no recorded dependencies.
 */
const ENVELOPE_KEY = "disclosure";

export function encodeAssistantDisclosure(deps: DisclosureDependencies): string {
  if (deps.unbounded) return JSON.stringify({ [ENVELOPE_KEY]: { v: 1, u: true } });
  return JSON.stringify({
    [ENVELOPE_KEY]: {
      v: 1,
      a: deps.actions,
      s: deps.servers.map((server) => [server.id, server.teamId, server.capability]),
      k: deps.knowledgeBases,
    },
  });
}

/** The recorded dependencies of an assistant reply, or null for a legacy reply that recorded none. */
export function decodeAssistantDisclosure(raw: string | null | undefined): DisclosureDependencies | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const envelope = (parsed as Record<string, unknown>)[ENVELOPE_KEY];
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  const record = envelope as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (record.u === true) return { ...emptyDisclosureDependencies(), unbounded: true };
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : null;
  const actions = strings(record.a);
  const knowledgeBases = strings(record.k);
  if (!actions || !knowledgeBases || !Array.isArray(record.s)) return { ...emptyDisclosureDependencies(), unbounded: true };
  const servers: DisclosedServerDependency[] = [];
  for (const entry of record.s) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !(entry[1] === null || typeof entry[1] === "string") ||
        (entry[2] !== "read" && entry[2] !== "connect")) {
      return { ...emptyDisclosureDependencies(), unbounded: true };
    }
    servers.push({ id: entry[0], teamId: entry[1], capability: entry[2] });
  }
  return { actions, servers, knowledgeBases };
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
} as const;

export type DisclosureActionRow = DisclosableAction & {
  id: string;
  conversationId?: string;
  messageId?: string;
  toolCallId?: string | null;
};

type DependencyDb = ServerGrantDb & {
  aiHostedAction?: { findMany?: (args: never) => Promise<unknown> };
  knowledgeBase?: { findMany?: (args: never) => Promise<unknown> };
};

/** Knowledge bases a search_knowledge result came from (recorded on each hit). */
export function knowledgeBasesOfAction(action: { actionType: string; result?: string | null }): string[] {
  if (action.actionType !== "search_knowledge" || !action.result) return [];
  try {
    const parsed: unknown = JSON.parse(action.result);
    const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    const data = record.data && typeof record.data === "object" && !Array.isArray(record.data) ? record.data as Record<string, unknown> : record;
    const hits = Array.isArray(data.hits) ? data.hits : [];
    return hits.flatMap((hit) => {
      const id = hit && typeof hit === "object" ? (hit as Record<string, unknown>).knowledgeBaseId : undefined;
      return typeof id === "string" && id ? [id] : [];
    });
  } catch {
    return [];
  }
}

/** Knowledge bases the viewer may currently read (team scope, live customer). */
export async function loadVisibleKnowledgeBases(
  session: HostedActionSession,
  ids: Iterable<string>,
  db: DependencyDb = prisma,
): Promise<Set<string>> {
  const wanted = [...new Set([...ids].filter(Boolean))];
  if (wanted.length === 0) return new Set();
  const findMany = db.knowledgeBase?.findMany as undefined | ((args: unknown) => Promise<unknown>);
  if (typeof findMany !== "function" || !sessionHasPermission(session, "ai:chat")) return new Set();
  const rows = await findMany.call(db.knowledgeBase, {
    where: { id: { in: wanted }, team: { deletedAt: null }, ...teamWhere(teamScope(session)) },
    select: { id: true },
  });
  return new Set((Array.isArray(rows) ? rows as Array<{ id: string }> : []).map((row) => row.id));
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
  const missing: string[] = [];
  for (const id of actionIds) {
    const row = known.get(id);
    if (row) actions.set(id, row);
    else missing.push(id);
  }
  const findActions = db.aiHostedAction?.findMany as undefined | ((args: unknown) => Promise<unknown>);
  if (missing.length && typeof findActions === "function") {
    const rows = await findActions.call(db.aiHostedAction, { where: { id: { in: missing } }, select: DISCLOSURE_ACTION_SELECT });
    for (const row of Array.isArray(rows) ? rows as DisclosureActionRow[] : []) actions.set(row.id, row);
  }
  const serverIds = new Set<string>();
  const knowledgeIds = new Set<string>();
  for (const action of actions.values()) {
    for (const id of collectHostedActionServerIds(action)) serverIds.add(id);
    for (const id of knowledgeBasesOfAction(action)) knowledgeIds.add(id);
  }
  for (const deps of list) {
    for (const server of deps.servers) serverIds.add(server.id);
    for (const id of deps.knowledgeBases) knowledgeIds.add(id);
  }
  const grants = await loadServerDisclosureGrants(session, serverIds, db);
  const knowledge = await loadVisibleKnowledgeBases(session, knowledgeIds, db);
  const actionVisible = new Map<string, boolean>();
  for (const [id, action] of actions) {
    actionVisible.set(id, actionDisclosure(session, grants, action).allVisible &&
      knowledgeBasesOfAction(action).every((kb) => knowledge.has(kb)));
  }
  return list.map((deps) => !deps.unbounded &&
    deps.actions.every((id) => actionVisible.get(id) === true) &&
    deps.servers.every((server) => sessionHasPermission(session, "server:read") && serverDependencyVisible(grants, server)) &&
    deps.knowledgeBases.every((id) => knowledge.has(id)));
}

/* ── Stored listing re-projection ───────────────────────────────────── */

type Viewer = HostedActionSession;

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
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

/**
 * Re-project a stored `list_scheduled_tasks` / `list_command_templates` result (the action's result or its tool
 * reply) for the viewer reading it now: a template body or a task's last result the viewer may not read is
 * blanked, as the listing itself does. Entries stored before the owner was recorded fail closed.
 */
export function reprojectStoredQueryResult(actionType: string, raw: string | null | undefined, viewer: Viewer): string | null | undefined {
  if (!raw || (actionType !== "list_scheduled_tasks" && actionType !== "list_command_templates")) return raw;
  const record = parseObject(raw);
  if (!record) return raw;
  const key = actionType === "list_scheduled_tasks" ? "tasks" : "templates";
  const container = listContainer(record, key);
  if (!container) return raw;
  const session = teamScope(viewer);
  const entries = (container.holder[key] as unknown[]).map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const entry = item as Record<string, unknown>;
    if (actionType === "list_scheduled_tasks") {
      // The listing's own rule, applied to a probe: it blanks the last result of a task the viewer may not read.
      const readable = projectScheduledTask({
        command: "", createdById: ownerOf(entry), reason: null, plan: null, verificationCommand: null, rollbackCommand: null,
        lastResult: "probe",
      }, session).lastResult !== null;
      return readable || entry.lastResult === null || entry.lastResult === undefined ? entry : { ...entry, lastResult: null };
    }
    const readable = canReadTemplateBody({ isBuiltin: entry.isBuiltin === true, createdById: ownerOf(entry) }, session);
    return readable ? entry : { ...entry, command: "", rollbackCommand: null };
  });
  const holder = { ...container.holder, [key]: entries };
  return JSON.stringify(container.nested ? { ...record, data: holder } : holder);
}
