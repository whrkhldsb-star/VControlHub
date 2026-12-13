import type { Prisma } from "@prisma/client";
import { getPermissionsFromRoles, sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ForbiddenError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { isContentFreeRedaction } from "./chat-message-payload";
import type { ChatStreamEvent } from "./chat-stream";
import {
  chatLogger,
  type ChatStreamInput,
  type ConversationForChat,
  type DisclosureScope,
  type HostedStreamIdentity,
} from "./chat-turn";
import { allowsAnyLiveTeamForAction, missingHostedPermission } from "./hosted-helpers";
import {
  decodeAssistantDisclosure,
  cardBodyVisible,
  disclosureCapabilityForAction,
  emptyDisclosureDependencies,
  encodeAssistantDisclosure,
  evaluateDisclosureDependencies,
  hasDisclosureDependencies,
  legacyAssistantCouldQuote,
  listingFieldsStillVisible,
  replayedListing,
  loadVisibleKnowledgeBases,
  loadServerDisclosureGrants,
  mergeDisclosureDependencies,
  type DisclosedServerDependency,
  type DisclosureActionRow,
  type DisclosureDependencies,
} from "./hosted-disclosure";

/** While text generated from protected sources streams to the page, the viewer's grants are read again this often. */
const STREAM_GRANT_RECHECK_INTERVAL_MS = 5_000;

export class HostedStreamAccessError extends ForbiddenError {}

/** Recheck the frozen target set (including query result provenance) against current grants.
 * A later round resends earlier results, so check all its inputs, not just the last tool call. */
export async function assertToolDisclosure(
  session: SessionPayload, scopes: DisclosureScope[], locale: Locale, db: Prisma.TransactionClient = prisma,
) {
  const denied = () => new HostedStreamAccessError(t("backend.ai.hostedAuthorizationChanged", locale));
  const groups = new Map<string, { teamId?: string | null; connect: boolean; ids: Set<string> }>();
  const knowledge = new Set<string>();
  for (const { actionType, teamId, serverIds, capability, knowledgeBases, params, listing } of scopes) {
    if (params && !cardBodyVisible({ actionType, params }, session)) throw denied();
    if (listing && !listingFieldsStillVisible({ actionType, result: listing }, session)) throw denied();
    if (knowledgeBases === null) throw denied();
    for (const kb of knowledgeBases ?? []) knowledge.add(kb);
    if (missingHostedPermission(session, actionType)) throw denied();
    if (!serverIds.length) continue;
    if (!sessionHasPermission(session, "server:read")) throw denied();
    // The shared predicate (hosted-disclosure.ts): only inventory and traffic need no connect grant.
    const connect = (capability ?? disclosureCapabilityForAction(actionType)) === "connect";
    const anyTeam = allowsAnyLiveTeamForAction(session, actionType, teamId);
    const key = JSON.stringify([anyTeam ? "__any__" : teamId, connect]);
    const group = groups.get(key) ?? { ...(anyTeam ? {} : { teamId }), connect, ids: new Set<string>() };
    for (const id of serverIds) group.ids.add(id);
    groups.set(key, group);
  }
  if (knowledge.size && (await loadVisibleKnowledgeBases(session, knowledge, db).catch(() => { throw denied(); })).size !== knowledge.size) throw denied();
  for (const { teamId, connect, ids } of groups.values()) {
    const count = await db.server.count({
      where: { id: { in: [...ids] }, teamId, AND: [serverTeamWhere(session), ...(connect ? [serverTeamWhere(session, "connect")] : [])] },
    }).catch(() => { throw denied(); });
    if (count !== ids.size) throw denied();
  }
}

export async function currentHostedSession(input: HostedStreamIdentity & { locale: Locale }) {
  const original = input.session;
  const current = await input.reloadSession().catch((error: unknown) => {
    chatLogger.warn("Could not revalidate hosted chat access", error, { userId: original.userId });
    return null;
  });
  const permissions = original.permissions ?? getPermissionsFromRoles(original.roles);
  if (!current || current.mustChangePassword || current.userId !== original.userId ||
      current.currentTeamId !== original.currentTeamId ||
      original.roles.some((role) => !current.roles.includes(role)) ||
      permissions.some((permission) => !sessionHasPermission(current, permission))) {
    throw new HostedStreamAccessError(t("backend.ai.hostedAuthorizationChanged", input.locale));
  }
  // A stream may use only the roles and grants with which its request started.
  return { ...current, roles: original.roles, permissions };
}

/**
 * Re-check every recorded source of the model's context (replayed tool results, earlier replies' sources, knowledge
 * excerpts) against the viewer's current grants. An unprovable source set cannot be submitted or released.
 */
export async function assertDependenciesVisible(
  session: SessionPayload,
  deps: DisclosureDependencies,
  locale: Locale,
  db?: Prisma.TransactionClient,
  known?: ReadonlyMap<string, DisclosureActionRow>,
) {
  if (!hasDisclosureDependencies(deps)) return;
  const [visible] = await evaluateDisclosureDependencies(session, [deps], db ?? prisma, known)
    .catch(() => [false]);
  if (!visible) throw new HostedStreamAccessError(t("backend.ai.hostedAuthorizationChanged", locale));
}

function storedRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Servers an unbound tool error named (inventory or probe facts), with the grant they need. */
function disclosedServersOfError(content: string): DisclosedServerDependency[] {
  const record = storedRecord(content);
  if (!record || !Array.isArray(record.disclosedServers)) return [];
  return record.disclosedServers.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const server = entry as Record<string, unknown>;
    if (typeof server.id !== "string" || !(server.teamId === null || typeof server.teamId === "string")) return [];
    return [{ id: server.id, teamId: server.teamId, capability: server.capability === "connect" ? "connect" as const : "read" as const }];
  });
}

/**
 * The disclosure dependencies of the history replayed to the provider: the hosted action behind every
 * replayed tool result, the servers named by replayed tool errors, and the recorded sources of every replayed reply.
 * A replayed legacy reply (no record) depends on every source before it on this page, and on everything before the
 * page when the page does not reach the start of the conversation.
 */
export function historyDisclosureDependencies(conversation: ConversationForChat, replayed: ConversationForChat["messages"]): DisclosureDependencies {
  const actionIds = new Set<string>();
  for (const message of conversation.messages) for (const action of message.hostedActions ?? []) actionIds.add(action.id);
  const sourcesOf = (message: ConversationForChat["messages"][number]): DisclosureDependencies => {
    if (message.role !== "tool") return emptyDisclosureDependencies();
    const record = storedRecord(message.content);
    // A withheld result is replayed as the redaction marker only: it discloses nothing.
    if (isContentFreeRedaction(message.content)) return emptyDisclosureDependencies();
    const id = actionIds.has(message.id) ? message.id : record && typeof record.actionId === "string" ? record.actionId : null;
    if (id) {
      return replayedListing(message.replayActionType ?? "", message.content, id) ??
        { ...emptyDisclosureDependencies(), actions: [id], knowledgeBases: message.replayKnowledgeBases ?? [] };
    }
    if (record?.redacted === true) return { ...emptyDisclosureDependencies(), unbounded: true };
    return { ...emptyDisclosureDependencies(), servers: disclosedServersOfError(message.content) };
  };
  const partialPage = conversation.messages.length >= 500;
  const parts: DisclosureDependencies[] = [];
  for (const message of replayed) {
    if (message.role === "tool") {
      parts.push(sourcesOf(message));
      continue;
    }
    if (message.role !== "assistant") continue;
    const recorded = decodeAssistantDisclosure(message.imageUrls);
    if (recorded) {
      parts.push(recorded);
      continue;
    }
    // compat(remove by 2027-06-30): a reply saved before its sources were recorded.
    if (legacyAssistantCouldQuote(message)) {
      parts.push({ ...emptyDisclosureDependencies(), unbounded: true });
      continue;
    }
    const index = conversation.messages.indexOf(message);
    const before = index >= 0 ? conversation.messages.slice(0, index) : conversation.messages;
    for (const earlier of before) {
      parts.push(sourcesOf(earlier));
      for (const action of earlier.hostedActions ?? []) parts.push({ ...emptyDisclosureDependencies(), actions: [action.id] });
    }
    if (partialPage) parts.push({ ...emptyDisclosureDependencies(), unbounded: true });
  }
  return mergeDisclosureDependencies(...parts);
}

/** The pins named to the provider: only those the viewer may still read (the stored set keeps scoping execution). */
export async function disclosedPinsFor(conversation: ConversationForChat, session: SessionPayload): Promise<DisclosedServerDependency[]> {
  const recorded = (conversation as { disclosedPinnedServerIds?: unknown }).disclosedPinnedServerIds;
  const ids: string[] = Array.isArray(recorded) ? recorded.filter((id): id is string => typeof id === "string") : conversation.pinnedServerIds ?? [];
  if (ids.length === 0) return [];
  const grants = await loadServerDisclosureGrants(session, ids).catch(() => null);
  return grants ? ids.flatMap(id => grants.read.has(id) ? [{ id, teamId: grants.read.get(id)!, capability: "read" as const }] : []) : [];
}

export function createStreamDisclosure(
  input: ChatStreamInput,
  abortController: AbortController,
  send: (payload: unknown) => void,
) {
  const disclosureScopes: DisclosureScope[] = [];
  const turnSources = { actions: new Set<string>(), servers: [] as DisclosedServerDependency[] };
  // History and knowledge the request carried: when any is protected, nothing generated from it is persisted
  // or released before the viewer's grants are checked again (as tool follow-ups always were).
  const protectedInputs = hasDisclosureDependencies(input.historyDependencies);
  const revalidateResults = async (tx?: Prisma.TransactionClient) => {
    const live = await currentHostedSession(input);
    await assertToolDisclosure(live, disclosureScopes, input.locale, tx);
    if (protectedInputs) await assertDependenciesVisible(live, input.historyDependencies, input.locale, tx, input.historyActions);
  };
  /** What a reply persisted now may quote: the history's sources and everything this turn added so far. */
  const replyDisclosure = () => encodeAssistantDisclosure(mergeDisclosureDependencies(
    input.historyDependencies,
    { actions: [...turnSources.actions], servers: turnSources.servers, knowledgeBases: disclosureScopes.flatMap(scope => scope.knowledgeBases ?? []) },
  ));
  // Text generated from protected sources (replayed tool results, knowledge excerpts) streams as it is written,
  // as every other answer does. It was sent to the provider only after the viewer's grants were checked; while
  // it streams they are read again every few seconds, and once more inside the transaction that persists the
  // reply. A grant lost on the way withdraws what was shown (a `retract` frame) and ends the answer with an
  // error: nothing generated from a source the viewer may no longer read stays on the page or in history.
  let releasedProtected = false;
  let revokedError: HostedStreamAccessError | null = null;
  const releaseEvent = (protect: boolean) => {
    let lastCheck = Date.now();
    let checking = false;
    return (event: ChatStreamEvent) => {
      if (revokedError) return;
      send(event);
      if (!protect) return;
      releasedProtected = true;
      if (checking || Date.now() - lastCheck < STREAM_GRANT_RECHECK_INTERVAL_MS) return;
      checking = true;
      void revalidateResults().then(
        () => undefined,
        (error: unknown) => {
          // Only a refusal withdraws the text; any other failure is decided by the check before persisting.
          if (error instanceof HostedStreamAccessError) {
            revokedError = error;
            abortController.abort(error);
          }
        },
      ).finally(() => {
        checking = false;
        lastCheck = Date.now();
      });
    };
  };

  return {
    disclosureScopes,
    turnSources,
    protectedInputs,
    revalidateResults,
    replyDisclosure,
    releaseEvent,
    assertNotRevoked() {
      if (revokedError) throw revokedError;
    },
    markPersisted() {
      releasedProtected = false;
    },
    get releasedProtected() {
      return releasedProtected;
    },
  };
}

export type StreamDisclosure = ReturnType<typeof createStreamDisclosure>;
