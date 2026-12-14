import type { TeamSession } from "@/lib/auth/team-scope";
import { isInterruptedMarkerMessage } from "./chat-message-payload";
import { disclosablePinnedServerIds, loadOwnedConversation, MESSAGE_TAKE, pinnedAutomationCeiling } from "./conversation-access";
import { sanitizeHostedActionForVisibleServers } from "./hosted-snapshot";
import { sanitizeStoredActionResult } from "./hosted-outcome";
import {
	legacyAssistantCouldQuote, listingFieldsStillVisible, reprojectStoredQueryResult, type DisclosureActionRow,
} from "./hosted-disclosure";
import { historyDisclosure } from "./conversation-history-sources";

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

type Disclosure = Awaited<ReturnType<typeof historyDisclosure>>;

function withheldMessages(disclosure: Disclosure, session: TeamSession) {
	const {
		chronological, envelopes, bindings, toolBindings, unboundToolErrors, toolKnowledge, visibleKnowledge,
		visibility, lostToDeletion, dependenciesVisible, failsForDeletion, legacyKnowledgeReadable, safeError,
	} = disclosure;
	let { withheldSource } = disclosure;
	// First pass: which replies and tool results are withheld. A page can begin after a tool reply. Without the
	// beginning of that turn we cannot prove that a generated follow-up (including another tool call) is independent.
	let withheldInTurn = chronological.length === MESSAGE_TAKE;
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
	return { hiddenTools, hiddenAssistants, withheldTools };
}

export async function getConversationById(id: string, session: TeamSession, before?: { createdAt: Date; id: string },
	/** Internal-only original receipts, separate from the public card and tool projections. */
	replaySources?: Map<string, DisclosureActionRow>) {
	const conv = await loadOwnedConversation(id, session, before);
	const disclosure = await historyDisclosure(id, conv, session, Boolean(before), replaySources);
	const { chronological, bindings, toolBindings, visibility, toolKnowledge } = disclosure;
	const { hiddenTools, hiddenAssistants, withheldTools } = withheldMessages(disclosure, session);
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
