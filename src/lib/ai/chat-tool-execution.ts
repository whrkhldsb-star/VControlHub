import { createHash } from "node:crypto";
import { t } from "@/lib/i18n/service-translations";
import { canonicalJson } from "@/lib/playbook/execution-definition";
import { assertToolDisclosure, currentHostedSession, HostedStreamAccessError } from "./chat-disclosure";
import { withChatGeneration } from "./chat-generation";
import { publicToolArguments } from "./chat-message-payload";
import { dispatchHostedChange, type HostedToolDispatch } from "./chat-tool-approval";
import { chatLogger, type DisclosureScope, type HostedToolInput, type ToolResult } from "./chat-turn";
import { disclosureCapabilityForAction, knowledgeBasesOfAction, type DisclosureCapability } from "./hosted-disclosure";
import {
  HostedServerDisclosureError,
  isNonDisclosingHostedError,
  missingHostedPermission,
  type DisclosedServerRef,
} from "./hosted-helpers";
import { createHostedAction, executeSafeAction, parseToolCall } from "./hosted-service";
import { collectHostedActionServerIds } from "./hosted-snapshot";
import { toolAvailableInMode } from "./hosted-tools";

async function dispatchHostedRead(
  input: HostedToolInput,
  { action, tool, toolCallId, dispatchSession, params, scope, revalidate, markAnswered }: HostedToolDispatch,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const execution = await executeSafeAction(
    { actionType: tool.actionType, serverId: action.serverId, teamId: action.teamId, params },
    { session: dispatchSession, locale: input.locale, revalidate, signal: input.signal, knowledgeBudget: input.knowledgeBudget },
  );
  const result = JSON.stringify(execution.data ?? null);
  scope.serverIds = collectHostedActionServerIds({ ...action, result });
  scope.capability = disclosureCapabilityForAction(tool.actionType, result);
  if (tool.actionType === "list_command_templates" || tool.actionType === "list_scheduled_tasks") scope.listing = result;
  if (tool.actionType === "search_knowledge" && execution.success) {
    scope.knowledgeBases = knowledgeBasesOfAction({ actionType: tool.actionType, result });
  }
  // Recheck live session AFTER acquiring the conversation/generation lock and BEFORE
  // persisting remote tool output into conversation history. If permissions/team/session
  // were revoked during execution or while waiting for the lock, still commit the audit
  // outcome on aiHostedAction, but withhold execution.data from both the DB and SSE stream.
  const postSessionError = await withChatGeneration(input.conversationId, input.userMessageId, async (tx) => {
    let accessError: HostedStreamAccessError | null = null;
    try {
      await input.checkContext(tx);
    } catch (err) {
      if (err instanceof HostedStreamAccessError) {
        accessError = err;
      } else {
        throw err;
      }
    }
    if (accessError) {
      const withheldMessage = accessError.message;
      await tx.aiHostedAction.update({
        where: { id: action.id },
        data: {
          status: execution.success ? "COMPLETED" : "FAILED",
          result: null,
          errorMessage: withheldMessage.slice(0, 2000),
          executedAt: new Date(),
          completedAt: new Date(),
        },
      });
      await tx.aiMessage.create({
        data: {
          conversationId: input.conversationId,
          id: action.id,
          role: "tool",
          content: JSON.stringify({ success: false, data: null, error: withheldMessage, redacted: true }),
          toolCallId,
        },
      });
      return accessError;
    }
    await tx.aiHostedAction.update({
      where: { id: action.id },
      data: {
        status: execution.success ? "COMPLETED" : "FAILED",
        result,
        errorMessage: execution.error,
        executedAt: new Date(),
        completedAt: new Date(),
      },
    });
    await tx.aiMessage.create({
      data: {
        conversationId: input.conversationId,
        id: action.id,
        role: "tool",
        content: JSON.stringify(execution),
        toolCallId,
      },
    });
    return null;
  }, input.leaseToken);
  markAnswered();
  if (postSessionError) {
    throw postSessionError;
  }
  // Final authorization check immediately before disclosing tool output over SSE.
  await input.checkContext();
  input.send({
    type: "tool_result",
    toolCallId,
    success: execution.success,
    data: execution.data,
    actionId: action.id,
  });
  const readResult = { toolCallId, toolName: tool.name, result: execution, needsApproval: false, actionId: action.id };
  // Only successful safe reads, after the final disclosure check. Neither call IDs nor audit timestamps
  // describe progress; the resolved target, arguments and authorized answer do. Never publish the digest.
  if (input.readDigests && execution.success) {
    input.readDigests.set(readResult, createHash("sha256").update(canonicalJson([tool.name, action.teamId, action.serverId, args, execution])).digest("hex"));
  }
  return readResult;
}

export async function processHostedTools(input: HostedToolInput): Promise<ToolResult[]> {
  const parsedCalls = input.toolCalls.flatMap((toolCall) => {
    const parsed = parseToolCall(toolCall);
    return parsed ? [{ toolCall, parsed }] : [];
  });
  // Plan-only mode used to be no more than a shorter tool list shown to the model; a model that called a change
  // tool by name anyway got its action created. The mode is decided here, where the calls are run.
  const blockedCalls = parsedCalls.filter(({ parsed }) => !toolAvailableInMode(parsed.tool, input.automationMode));
  const runnableCalls = parsedCalls.filter((call) => !blockedCalls.includes(call));

  const results: ToolResult[] = [];
  const revalidate = async () => {
    input.signal.throwIfAborted();
    await input.checkContext();
    await withChatGeneration(input.conversationId, input.userMessageId, async () => undefined, input.leaseToken);
    input.signal.throwIfAborted();
  };
  // A call left without a result broke the thread: providers reject every
  // later request whose history holds an unanswered call. A call to a tool
  // that does not exist, or one that failed before its result was recorded,
  // is answered with the error, which the model then sees.
  const answerWithError = async (
    toolCallId: string,
    toolName: string,
    error: string,
    meta?: { nonDisclosing?: true; disclosedServers?: DisclosedServerRef[]; capability?: DisclosureCapability },
  ) => {
    const execution = { success: false, data: null, error };
    // The binding of a disclosing error travels with it: a connect-capability fact records its capability, so
    // history and replay re-check the stricter grant (an inventory fact keeps the original two-key shape).
    const disclosed = meta?.disclosedServers?.map((server) => meta.capability === "connect"
      ? { id: server.id, teamId: server.teamId, capability: "connect" as const }
      : { id: server.id, teamId: server.teamId });
    const stored = meta?.nonDisclosing
      ? { ...execution, nonDisclosing: true as const }
      : disclosed?.length
        ? { ...execution, disclosedServers: disclosed }
        : execution;
    if (disclosed?.length) {
      for (const server of disclosed) {
        input.turnSources.servers.push({ id: server.id, teamId: server.teamId, capability: meta?.capability ?? "read" });
      }
    }
    input.signal.throwIfAborted();
    await withChatGeneration(input.conversationId, input.userMessageId, (tx) => tx.aiMessage.create({
      data: { conversationId: input.conversationId, role: "tool", content: JSON.stringify(stored), toolCallId },
    }), input.leaseToken).catch((recordError) => chatLogger.warn("failed to record a tool call error", {
      toolCallId,
      error: recordError instanceof Error ? recordError.message : String(recordError),
    }));
    input.send({ type: "tool_result", toolCallId, success: false, data: null });
    results.push({ toolCallId, toolName, result: execution, needsApproval: false });
  };
  const parsedIds = new Set(parsedCalls.map(({ toolCall }) => toolCall.id));
  for (const toolCall of input.toolCalls) {
    if (parsedIds.has(toolCall.id)) continue;
    await answerWithError(toolCall.id, toolCall.function.name, t("apiAiChat.unknownTool", input.locale, { name: toolCall.function.name }), { nonDisclosing: true });
  }
  for (const { toolCall, parsed } of blockedCalls) {
    await answerWithError(toolCall.id, parsed.tool.name, t("apiAiChat.toolUnavailableInPlanMode", input.locale, { name: parsed.tool.name }), { nonDisclosing: true });
  }
  // Each action has dependent create/execute/update writes, so this loop is
  // intentionally sequential rather than a batch or Promise.all.
  for (const { parsed } of runnableCalls) {
    const { tool, args, toolCallId } = parsed;
    input.signal.throwIfAborted();
    const session = await currentHostedSession(input);
    input.signal.throwIfAborted();
    // Permission before any row exists: an unauthorised call used to
    // leave an APPROVED→FAILED action behind.
    const missing = missingHostedPermission(session, tool.actionType);
    if (missing) {
      await answerWithError(toolCallId, tool.name, t("backend.ai.permissionDenied.required", input.locale, { permission: missing }), { nonDisclosing: true });
      continue;
    }
    let answered = false;
    let actionId: string | null = null;
    try {
      const action = await createHostedAction({
        conversationId: input.conversationId,
        messageId: input.assistantMessageId,
        userMessageId: input.userMessageId,
        leaseToken: input.leaseToken,
        toolCallId,
        tool,
        args,
        userId: session.userId,
        session,
        signal: input.signal,
        revalidate,
      });
      actionId = action.id;
      // Whatever this action later returns is part of what the turn's replies may quote.
      input.turnSources.actions.add(action.id);
      const dispatchSession = await currentHostedSession(input);
      const scope: DisclosureScope = { actionType: tool.actionType, teamId: action.teamId, serverIds: collectHostedActionServerIds(action), params: action.params };
      input.disclosureScopes.push(scope);
      await input.checkContext();
      input.signal.throwIfAborted();
      // Creation rechecks the live mode. A rejected proposal must never appear as awaiting approval.
      const params = JSON.parse(action.params) as Record<string, unknown>;
      input.send({
        type: "tool_call",
        toolCall: {
          id: toolCallId,
          name: tool.name,
          args: publicToolArguments(tool.name, args),
          riskLevel: params.commandRisk ?? action.effectiveRisk,
          autoApproved: tool.kind === "read",
          actionName: tool.actionName,
          actionType: tool.actionType,
        },
      });
      const dispatch = {
        action, tool, toolCallId, dispatchSession, params, scope, revalidate,
        markAnswered: () => { answered = true; },
      };
      const result = tool.kind === "read"
        ? await dispatchHostedRead(input, dispatch, args)
        : await dispatchHostedChange(input, dispatch);
      results.push(result);
    } catch (error) {
      chatLogger.warn("hosted tool call failed", {
        toolCallId,
        tool: tool.name,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!answered) {
        const message = error instanceof Error ? error.message : t("backend.ai.unknownError", input.locale);
        // The action row of a call that failed here would otherwise keep
        // showing as approved, never run.
        if (actionId) {
          const id = actionId;
          // Readers of a failed card and providers replaying this turn see the same outcome.
          // A concurrent confirmation that claimed the card owns its result.
          await withChatGeneration(input.conversationId, input.userMessageId, async (tx) => {
            const updated = await tx.aiHostedAction.updateMany({
              where: { id, status: tool.kind === "read" ? "APPROVED" : "PENDING_APPROVAL" },
              data: { status: "FAILED", errorMessage: message.slice(0, 2000), completedAt: new Date() },
            });
            if (!updated.count) return;
            const content = JSON.stringify({ actionId: id, success: false, status: "FAILED", error: message });
            await tx.aiMessage.upsert({
              where: { id }, update: { content },
              create: { id, conversationId: input.conversationId, role: "tool", content, toolCallId },
            });
          }, input.leaseToken);
          if (!(error instanceof HostedStreamAccessError) && !input.signal.aborted) {
            input.send({ type: "tool_result", toolCallId, success: false, actionId: id });
            results.push({ toolCallId, toolName: tool.name, result: { success: false, error: message }, needsApproval: false });
          }
        }
        input.signal.throwIfAborted();
        if (!(error instanceof HostedStreamAccessError) && !actionId) {
          if (error instanceof HostedServerDisclosureError && error.disclosedServers.length > 0) {
            // The error names servers (inventory) or repeats what the machine answered (a probe or transport
            // fact): it is bound to those servers with the grant it needs, and every later release re-checks it.
            const errSession = await currentHostedSession(input);
            const byTeam = new Map<string | null, string[]>();
            for (const server of error.disclosedServers) {
              const list = byTeam.get(server.teamId) ?? [];
              list.push(server.id);
              byTeam.set(server.teamId, list);
            }
            for (const [teamId, serverIds] of byTeam) {
              input.disclosureScopes.push(error.capability === "connect"
                ? { actionType: tool.actionType, teamId, serverIds, capability: "connect" }
                : { actionType: "list_servers", teamId, serverIds, capability: "read" });
            }
            await assertToolDisclosure(errSession, input.disclosureScopes, input.locale);
            await answerWithError(toolCallId, tool.name, message, { disclosedServers: error.disclosedServers, capability: error.capability });
          } else if (isNonDisclosingHostedError(error)) {
            await answerWithError(toolCallId, tool.name, message, { nonDisclosing: true });
          } else {
            // An error nothing binds to a grant (a database, transport or unexpected failure) may carry remote or
            // inventory facts: the model, the done event and the transcript get fixed copy instead (operators keep
            // the log above). It stays unmarked, so the transcript still treats the turn after it fail-closed.
            await answerWithError(
              toolCallId,
              tool.name,
              t("backend.ai.executionFailed", input.locale, { error: t("backend.ai.unknownError", input.locale) }),
            );
          }
        }
      }
      if (error instanceof HostedStreamAccessError) throw error;
    }
  }
  return results;
}
