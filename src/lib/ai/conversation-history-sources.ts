import { sessionHasPermission } from "@/lib/auth/authorization";
import { teamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { MESSAGE_TAKE, type loadOwnedConversation } from "./conversation-access";
import { collectHostedActionServerIds } from "./hosted-snapshot";
import {
	actionDisclosure,
	cardSourceDependencies,
	decodeAssistantDisclosure,
	DISCLOSURE_ACTION_SELECT,
	evaluateDisclosureDependencies,
	knowledgeBasesOfAction,
	listingFieldsStillVisible,
	listingBodiesVisible,
	loadDeletedServerIds,
	loadServerDisclosureGrants,
	loadVisibleKnowledgeBases,
	serverDependencyVisible,
	sourceOnlyLostToDeletion,
	type DisclosedServerDependency,
	type DisclosureActionRow,
	type DisclosureDependencies,
} from "./hosted-disclosure";

type Conversation = Awaited<ReturnType<typeof loadOwnedConversation>>;
type Binding = DisclosureActionRow & { toolCallId: string | null };

type ParsedUnboundToolError =
	| { kind: "nonDisclosing" }
	| { kind: "disclosedServers"; servers: DisclosedServerDependency[] };

export function parseUnboundToolError(content: string): ParsedUnboundToolError | null {
	try {
		const parsed: unknown = JSON.parse(content);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const record = parsed as Record<string, unknown>;
		if (record.success !== false || record.data !== null || typeof record.error !== "string") return null;
		const keys = Object.keys(record);
		if (
			record.nonDisclosing === true &&
			keys.length === 4 &&
			keys.every((key) => key === "success" || key === "data" || key === "error" || key === "nonDisclosing")
		) {
			return { kind: "nonDisclosing" };
		}
		if (
			Array.isArray(record.disclosedServers) &&
			record.disclosedServers.length > 0 &&
			keys.length === 4 &&
			keys.every((key) => key === "success" || key === "data" || key === "error" || key === "disclosedServers")
		) {
			const servers: DisclosedServerDependency[] = [];
			for (const item of record.disclosedServers) {
				if (!item || typeof item !== "object" || Array.isArray(item)) return null;
				const entry = item as Record<string, unknown>;
				const entryKeys = Object.keys(entry);
				const capability = entry.capability === undefined ? "read" : entry.capability;
				if (
					!(entryKeys.length === 2 || (entryKeys.length === 3 && Object.hasOwn(entry, "capability"))) ||
					typeof entry.id !== "string" ||
					!entry.id.trim() ||
					!(entry.teamId === null || typeof entry.teamId === "string") ||
					(capability !== "read" && capability !== "connect")
				) {
					return null;
				}
				servers.push({ id: entry.id, teamId: entry.teamId, capability });
			}
			return { kind: "disclosedServers", servers };
		}
		return null;
	} catch {
		return null;
	}
}

async function bindHistorySources(id: string, conv: Conversation, before: boolean) {
	const bindings = new Map<string, Binding>();
	for (const message of conv.messages) for (const action of message.hostedActions) bindings.set(action.id, { ...action, message });
	const toolBindings = new Map<string, string>();
	const missing = new Set<string>();
	for (const message of conv.messages) {
		if (message.role !== "tool") continue;
		let bindingId = message.id;
		// Current results use the action id as their primary key. Legacy approval
		// messages recorded it in the envelope; a provider toolCallId is not unique.
		if (!bindings.has(bindingId)) {
			try {
				const stored = JSON.parse(message.content);
				if (typeof stored?.actionId === "string") bindingId = stored.actionId;
			} catch { /* no legacy binding */ }
		}
		toolBindings.set(message.id, bindingId);
		if (!bindings.has(bindingId)) missing.add(bindingId);
	}
	// Each reply records the sources it was generated from; legacy replies recorded none.
	const envelopes = new Map<string, DisclosureDependencies | null>();
	for (const message of conv.messages) {
		if (message.role !== "assistant") continue;
		const deps = decodeAssistantDisclosure(message.imageUrls);
		envelopes.set(message.id, deps);
		for (const actionId of deps?.actions ?? []) if (!bindings.has(actionId)) missing.add(actionId);
	}
	if (missing.size) {
		// The card's assistant message (or a reply's source) can fall outside this 500-message page.
		const rows = await prisma.aiHostedAction.findMany({ where: { conversationId: id, id: { in: [...missing] } },
			select: DISCLOSURE_ACTION_SELECT });
		for (const row of Array.isArray(rows) ? rows : []) bindings.set(row.id, row);
	}
	const chronological = [...conv.messages].reverse();
	// A legacy reply after a withheld source cannot prove it does not quote it: withhold it. When this page
	// does not start at the beginning of the conversation, the sources before it decide where that begins.
	const pageIsPartial = Boolean(before) || conv.messages.length === MESSAGE_TAKE;
	// compat(remove by 2027-06-30): replies saved before their sources were recorded are judged by what they could have quoted.
	const hasLegacyReply = chronological.some((message) => message.role === "assistant" && !envelopes.get(message.id));
	let priorActions: Binding[] = [];
	let priorToolErrors: Array<{ id: string; content: string }> = [];
	const first = chronological[0];
	if (pageIsPartial && hasLegacyReply && first) {
		const priorWhere = { conversationId: id, OR: [{ createdAt: { lt: first.createdAt } }, { createdAt: first.createdAt, id: { lt: first.id } }] };
		const actionRows = await prisma.aiHostedAction.findMany({ where: priorWhere, select: DISCLOSURE_ACTION_SELECT });
		priorActions = Array.isArray(actionRows) ? actionRows : [];
		const errorRows = typeof prisma.aiMessage?.findMany === "function"
			? await prisma.aiMessage.findMany({
				where: { ...priorWhere, role: "tool", id: { notIn: priorActions.map((action) => action.id) }, NOT: { content: { contains: "\"actionId\"" } } },
				select: { id: true, content: true },
			})
			: [];
		priorToolErrors = Array.isArray(errorRows) ? errorRows : [];
	}
	return { chronological, envelopes, bindings, toolBindings, priorActions, priorToolErrors, hasLegacyReply };
}

type Sources = Awaited<ReturnType<typeof bindHistorySources>>;

async function resolveHistoryGrants(conv: Conversation, session: TeamSession, sources: Sources) {
	const { bindings, toolBindings, envelopes, priorActions, priorToolErrors } = sources;
	const allServerIds = new Set<string>();
	for (const action of [...bindings.values(), ...priorActions]) for (const sid of collectHostedActionServerIds(action)) allServerIds.add(sid);
	const unboundToolErrors = new Map<string, ParsedUnboundToolError>();
	for (const message of conv.messages) {
		if (message.role !== "tool") continue;
		if (bindings.has(toolBindings.get(message.id) ?? "")) continue;
		const parsedError = parseUnboundToolError(message.content);
		if (!parsedError) continue;
		unboundToolErrors.set(message.id, parsedError);
		if (parsedError.kind === "disclosedServers") {
			for (const server of parsedError.servers) allServerIds.add(server.id);
		}
	}
	const priorErrors = priorToolErrors.map((message) => parseUnboundToolError(message.content));
	for (const parsedError of priorErrors) if (parsedError?.kind === "disclosedServers") for (const server of parsedError.servers) allServerIds.add(server.id);
	for (const deps of envelopes.values()) for (const server of deps?.servers ?? []) allServerIds.add(server.id);
	// One action-aware predicate: command output, previews and targets need read AND connect.
	const grants = await loadServerDisclosureGrants(session, allServerIds);
	const canReadServers = sessionHasPermission(session, "server:read");
	// Servers that are gone altogether (not merely out of the viewer's reach): what ran on them stays withheld, but
	// it no longer withholds the replies of every later turn.
	const unreadableServerIds = [...allServerIds].filter((serverId) => !grants.read.has(serverId));
	const deletedServers = unreadableServerIds.length
		? await loadDeletedServerIds(unreadableServerIds).catch(() => new Set<string>())
		: new Set<string>();
	const knowledgeIds = new Set<string>();
	for (const action of [...bindings.values(), ...priorActions]) for (const kb of knowledgeBasesOfAction(action) ?? []) knowledgeIds.add(kb);
	// Legacy tool rows may be the only surviving copy of the hits. Never infer provenance from an empty action result.
	const toolKnowledge = new Map<string, string[] | null>();
	for (const message of conv.messages) {
		if (message.role !== "tool" || bindings.get(toolBindings.get(message.id) ?? "")?.actionType !== "search_knowledge") continue;
		const bases = knowledgeBasesOfAction({ actionType: "search_knowledge", result: message.content });
		toolKnowledge.set(message.id, bases);
		for (const kb of bases ?? []) knowledgeIds.add(kb);
	}
	for (const deps of envelopes.values()) for (const kb of deps?.knowledgeBases ?? []) knowledgeIds.add(kb);
	const rows = [...bindings.values(), ...priorActions];
	const [visibleKnowledge, origins] = await Promise.all([loadVisibleKnowledgeBases(session, knowledgeIds),
		evaluateDisclosureDependencies(session, rows.map(cardSourceDependencies), prisma, bindings)]);
	const hiddenOrigins = new Set(rows.filter((_, i) => !origins[i]).map(row => row.id));
	return {
		grants, canReadServers, deletedServers, hiddenOrigins, visibleKnowledge, toolKnowledge,
		unboundToolErrors, priorErrors,
	};
}

export async function historyDisclosure(
	id: string, conv: Conversation, session: TeamSession, before: boolean, replaySources?: Map<string, DisclosureActionRow>,
) {
	const sources = await bindHistorySources(id, conv, before);
	const { bindings, toolBindings, chronological, envelopes, priorActions, hasLegacyReply } = sources;
	const { grants, canReadServers, deletedServers, hiddenOrigins, visibleKnowledge, toolKnowledge, unboundToolErrors, priorErrors }
		= await resolveHistoryGrants(conv, session, sources);
	for (const [id, action] of bindings) replaySources?.set(id, action);
	function visibility(action: Binding) {
		const disclosure = actionDisclosure(session, grants, action);
		if (hiddenOrigins.has(action.id)) return { visible: new Set<string>(), allowed: false, allVisible: false, sourceHidden: true };
		return disclosure;
	}
	const serverDependencyOk = (server: DisclosedServerDependency) =>
		deletedServers.has(server.id) || (canReadServers && serverDependencyVisible(grants, server));
	const safeError = (parsedError: ParsedUnboundToolError | null | undefined) => parsedError?.kind === "nonDisclosing" || (
		parsedError?.kind === "disclosedServers" && parsedError.servers.every(serverDependencyOk)
	);
	/** Withheld only because a server it names was deleted (its origin and everything else still checks out). */
	const lostToDeletion = (action: Binding) => !hiddenOrigins.has(action.id) &&
		listingFieldsStillVisible(action, session) && sourceOnlyLostToDeletion(session, grants, action, deletedServers);
	const actionDependencyVisible = (deps: DisclosureDependencies, actionId: string) => {
		const action = bindings.get(actionId);
		return Boolean(action && visibility(action).allVisible && (deps.projectedListings?.includes(actionId) || listingFieldsStillVisible(action, session)));
	};
	/**
	 * `turnActions`: the actions of the reply's own turn. Those must be visible as they are; a source of an EARLIER
	 * turn that is withheld only because its server was deleted no longer withholds the reply (a deleted server
	 * used to blank every later reply of the conversation, for good).
	 */
	const dependenciesVisible = (deps: DisclosureDependencies, turnActions: ReadonlySet<string>) => !deps.unbounded && listingBodiesVisible(deps, session) &&
		deps.actions.every((actionId) => {
			if (actionDependencyVisible(deps, actionId)) return true;
			const action = bindings.get(actionId);
			return Boolean(action && !turnActions.has(actionId) && lostToDeletion(action));
		}) &&
		deps.servers.every(serverDependencyOk) &&
		deps.knowledgeBases.every((kb) => visibleKnowledge.has(kb));
	/** A reply's recorded sources fail only for a deleted server (the placeholder then says so). */
	const failsForDeletion = (deps: DisclosureDependencies) => !deps.unbounded &&
		deps.knowledgeBases.every((kb) => visibleKnowledge.has(kb)) && deps.servers.every(serverDependencyOk) &&
		deps.actions.every((actionId) => {
			if (actionDependencyVisible(deps, actionId)) return true;
			const action = bindings.get(actionId);
			return Boolean(action && lostToDeletion(action));
		});
	/**
	 * A reply written before sources were recorded with replies could quote what automatic retrieval put in front of
	 * its question. That came from the knowledge bases of the conversation's customer: while the viewer (the
	 * conversation's owner) can still read every one of them, such a reply is shown. It used to be withheld for good.
	 */
	let legacyKnowledgeReadable = false;
	if (hasLegacyReply && sessionHasPermission(session, "ai:chat") && typeof prisma.knowledgeBase?.count === "function") {
		const customerBases = { ...(conv.teamId ? { teamId: conv.teamId } : {}), team: { deletedAt: null } };
		const [total, readable] = await Promise.all([
			prisma.knowledgeBase.count({ where: customerBases }),
			prisma.knowledgeBase.count({ where: { AND: [customerBases, teamWhere(session)] } }),
		]).catch(() => [1, 0]);
		legacyKnowledgeReadable = total === readable;
	}
	// Sources before this page that are withheld now: every legacy reply after them is withheld too (a source lost
	// only to the deletion of its server does not count).
	const withheldSource = priorActions.some((action) => (!visibility(action).allVisible || !listingFieldsStillVisible(action, session)) && !lostToDeletion(action)) || priorErrors.some((parsedError) => !safeError(parsedError));
	return {
		chronological, envelopes, bindings, toolBindings, unboundToolErrors, toolKnowledge, visibleKnowledge,
		visibility, lostToDeletion, dependenciesVisible, failsForDeletion, legacyKnowledgeReadable, safeError, withheldSource,
	};
}
