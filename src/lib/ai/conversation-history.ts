import { sessionHasPermission } from "@/lib/auth/authorization";
import { teamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { isInterruptedMarkerMessage } from "./chat-message-payload";
import { disclosablePinnedServerIds, loadOwnedConversation, MESSAGE_TAKE, pinnedAutomationCeiling } from "./conversation-access";
import { collectHostedActionServerIds, sanitizeHostedActionForVisibleServers } from "./hosted-snapshot";
import { sanitizeStoredActionResult } from "./hosted-outcome";
import {
	actionDisclosure,
	cardSourceDependencies,
	decodeAssistantDisclosure,
	DISCLOSURE_ACTION_SELECT,
	evaluateDisclosureDependencies,
	knowledgeBasesOfAction,
	legacyAssistantCouldQuote,
	listingFieldsStillVisible,
	listingBodiesVisible,
	loadDeletedServerIds,
	loadServerDisclosureGrants,
	loadVisibleKnowledgeBases,
	reprojectStoredQueryResult,
	serverDependencyVisible,
	sourceOnlyLostToDeletion,
	type DisclosedServerDependency,
	type DisclosureActionRow,
	type DisclosureDependencies,
} from "./hosted-disclosure";

/** Why a reply is withheld from the transcript (the page says so instead of showing an empty bubble). */
export type WithheldReason =
	/** A server this turn worked on has been deleted: what it returned can no longer be shown. */
	| "server_deleted"
	/** The viewer may no longer read something the reply was generated from (a server, a knowledge base, a listing). */
	| "access_changed"
	/** Written before sources were recorded with replies, and its sources cannot be established now. */
	| "legacy_unverifiable"
	/** The turn began before the messages loaded here. */
	| "history_window";

const REDACTED_TOOL_ARGUMENTS = JSON.stringify({ redacted: true });

/** Replace the arguments of each withheld call (id kept, so history still pairs call and reply). */
function projectToolCalls(raw: string, withheld: (callId: string) => boolean): string {
	let calls: unknown;
	try {
		calls = JSON.parse(raw);
	} catch {
		return raw;
	}
	if (!Array.isArray(calls)) return raw;
	let changed = false;
	const projected = calls.map((call) => {
		if (!call || typeof call !== "object" || Array.isArray(call)) return call;
		const record = call as { id?: unknown; function?: Record<string, unknown> };
		if (typeof record.id !== "string" || !withheld(record.id)) return call;
		changed = true;
		return { ...record, function: { ...(record.function ?? {}), arguments: REDACTED_TOOL_ARGUMENTS } };
	});
	return changed ? JSON.stringify(projected) : raw;
}

type ParsedUnboundToolError =
	| { kind: "nonDisclosing" }
	| { kind: "disclosedServers"; servers: DisclosedServerDependency[] };

function parseUnboundToolError(content: string): ParsedUnboundToolError | null {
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

export async function getConversationById(id: string, session: TeamSession, before?: { createdAt: Date; id: string },
	/** Internal-only original receipts, separate from the public card and tool projections. */
	replaySources?: Map<string, DisclosureActionRow>) {
	const conv = await loadOwnedConversation(id, session, before);
	type Binding = DisclosureActionRow & { toolCallId: string | null };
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
	let withheldSource = priorActions.some((action) => (!visibility(action).allVisible || !listingFieldsStillVisible(action, session)) && !lostToDeletion(action)) || priorErrors.some((parsedError) => !safeError(parsedError));
	// First pass: which replies and tool results are withheld. A page can begin after a tool reply. Without the
	// beginning of that turn we cannot prove that a generated follow-up (including another tool call) is independent.
	let withheldInTurn = conv.messages.length === MESSAGE_TAKE;
	let withheldCall = withheldInTurn;
	// Tool results redacted in the transcript, and those among them that withhold what depends on them (a safe,
	// non-disclosing error stays redacted but withholds nothing).
	const hiddenTools = new Set<string>();
	const withheldTools = new Set<string>();
	const hiddenAssistants = new Map<string, WithheldReason>();
	// Why the rest of the current turn is withheld, and the actions the turn has made so far.
	let turnReason: WithheldReason = "history_window";
	const turnActions = new Set<string>();
	for (const message of chronological) {
		if (message.role === "user") {
			withheldInTurn = withheldCall = false;
			turnActions.clear();
		}
		if (message.role === "assistant") {
			withheldCall = withheldInTurn;
			const deps = envelopes.get(message.id);
			let reason: WithheldReason | null = null;
			if (withheldInTurn) reason = turnReason;
			else if (deps) reason = dependenciesVisible(deps, turnActions) ? null : failsForDeletion(deps) ? "server_deleted" : "access_changed";
			else if (withheldSource) reason = "access_changed";
			// Pre-envelope generated prose could quote automatic retrieval without a hosted search or citation.
			else if (legacyAssistantCouldQuote(message) && !legacyKnowledgeReadable) reason = "legacy_unverifiable";
			if (reason) {
				hiddenAssistants.set(message.id, reason);
				withheldCall = true;
				if (!withheldInTurn) turnReason = reason;
			}
			for (const action of message.hostedActions) turnActions.add(action.id);
			continue;
		}
		if (message.role !== "tool") continue;
		const action = bindings.get(toolBindings.get(message.id) ?? "");
		const unboundError = !withheldCall && !action ? unboundToolErrors.get(message.id) : undefined;
		// Withheld for the viewer's grants (or an unprovable binding), as opposed to only following a withheld call.
		const accessHidden = !action || action.toolCallId !== message.toolCallId || !visibility(action).allVisible ||
			(toolKnowledge.has(message.id) && !toolKnowledge.get(message.id)?.every(kb => visibleKnowledge.has(kb)));
		const hideTool = withheldCall || accessHidden;
		// Hidden for nothing but the deletion of its server: the turn stays withheld, later turns are not tainted.
		const deletionOnly = Boolean(action && action.toolCallId === message.toolCallId && lostToDeletion(action) &&
			(!toolKnowledge.has(message.id) || toolKnowledge.get(message.id)?.every(kb => visibleKnowledge.has(kb))));
		if (action) turnActions.add(action.id);
		if (hideTool) hiddenTools.add(message.id);
		if (hideTool && !safeError(unboundError)) {
			withheldTools.add(message.id);
			if (!withheldInTurn) turnReason = deletionOnly ? "server_deleted" : "access_changed";
			withheldInTurn = true;
		}
		if (accessHidden && !deletionOnly && !safeError(action ? undefined : unboundToolErrors.get(message.id))) withheldSource = true;
		if (action && !listingFieldsStillVisible(action, session)) withheldSource = true;
	}
	// The pins the viewer may still see; the stored set keeps scoping execution.
	const disclosedPinnedServerIds = await disclosablePinnedServerIds(conv.pinnedServerIds ?? [], session);
	return {
		...conv,
		disclosedPinnedServerIds,
		automationCeiling: await pinnedAutomationCeiling(conv.pinnedServerIds ?? []),
		messages: chronological.map((message, index) => {
			const hideTool = message.role === "tool" && hiddenTools.has(message.id);
			const hideAssistant = message.role === "assistant" && hiddenAssistants.has(message.id);
			const boundAction = message.role === "tool" && !hideTool ? bindings.get(toolBindings.get(message.id) ?? "") : undefined;
			// A call whose action or reply is withheld keeps its id (history pairing) but not its arguments:
			// its action is bound by this assistant message and the call id, never by the call id alone.
			let toolCalls = message.toolCalls;
			if (message.role === "assistant" && !hideAssistant) {
				const replies = new Map<string, string>();
				for (let j = index + 1; chronological[j]?.role === "tool"; j += 1) {
					const reply = chronological[j]!;
					if (reply.toolCallId && !replies.has(reply.toolCallId)) replies.set(reply.toolCallId, reply.id);
				}
				toolCalls = projectToolCalls(message.toolCalls, (callId) => {
					const bound = message.hostedActions.find((action) => action.toolCallId === callId);
					if (bound) return !visibility(bound).allVisible;
					const replyId = replies.get(callId);
					return Boolean(replyId && withheldTools.has(replyId));
				});
			}
			return {
				...message,
				replayActionType: boundAction?.actionType,
				replayKnowledgeBases: boundAction ? toolKnowledge.get(message.id) ?? [] : [],
				...(hideTool ? { content: JSON.stringify({ redacted: true, data: null }) } : {}),
				...(boundAction ? { content: reprojectStoredQueryResult(boundAction.actionType, message.content, session) ?? message.content } : {}),
				// A withheld reply says that it is withheld, and why: an empty bubble with a Copy button explained nothing.
				...(hideAssistant
					? { content: "", reasoningContent: null, toolCalls: "[]", withheld: true as const, withheldReason: hiddenAssistants.get(message.id) ?? "access_changed" }
					: { toolCalls }),
				// The marker of an aborted stream: the page continues from the turn before it.
				...(isInterruptedMarkerMessage(message) ? { interrupted: true as const } : {}),
				hostedActions: hideAssistant ? [] : message.hostedActions.map((action) => {
					const { visible, allowed, allVisible, sourceHidden } = visibility(action);
					const nextAction = allVisible
						? { ...action, result: reprojectStoredQueryResult(action.actionType, action.result, session) ?? null }
						: { ...action, ...(sourceHidden && { commandRequestId: null }), errorMessage: null, result: allowed ? sanitizeStoredActionResult(action.result, visible, action.actionType, { allVisible: false }) : null };
					return sanitizeHostedActionForVisibleServers(nextAction, visible, allowed);
				}),
			};
		}),
	};
}
