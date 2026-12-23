import type { Dispatch, SetStateAction } from "react";

import type { TFn } from "@/lib/i18n/core";
import { randomId } from "@/lib/ui/random-id";
import { approvalRiskDisplay } from "../ai-automation-mode";
import { parseRiskReasons, summarizeToolData } from "../ai-hosted-action-utils";
import type { Message, StreamStep, ToolApprovalNeeded, ToolCallEvent } from "../ai-types";

/** An Auto / Full auto step, as a `tool_execution` frame reports it. */
export type ToolExecutionEvent = {
  conversationId: string;
  toolCallId: string;
  actionId: string;
  commandRequestId: string | null;
  phase: NonNullable<StreamStep["phase"]>;
  effectiveRisk?: string;
  decisionSource?: string;
  exitCode?: number | null;
};

const EXECUTION_PHASES = new Set<NonNullable<StreamStep["phase"]>>(["running", "completed", "failed", "timeout", "awaiting_review"]);

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Adds a step, or updates the one with the same call id: a call is reported, then answered. A pure function for
 * state updaters (React runs those twice in development).
 */
export function upsertStreamStep(steps: StreamStep[], next: Partial<StreamStep> & { toolCallId: string }): StreamStep[] {
  const index = steps.findIndex((step) => step.toolCallId === next.toolCallId);
  if (index === -1) return [...steps, { name: null, state: "running", ...next }];
  return steps.map((step, i) => (i === index ? { ...step, ...next, name: next.name ?? step.name } : step));
}

/** A `tool_result` frame as a step update: its state, and what the answer says (no key is set to undefined). */
export function toolResultStepUpdate(frame: Record<string, unknown>): Partial<StreamStep> & { toolCallId: string } {
  const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
  const summary = summarizeToolData(frame.data);
  return {
    toolCallId,
    state: frame.success === true ? "succeeded" : "failed",
    ...(text(frame.actionId) ? { actionId: text(frame.actionId) } : {}),
    ...(summary.count !== undefined ? { resultCount: summary.count } : {}),
    ...(summary.exitCode !== undefined ? { exitCode: summary.exitCode } : {}),
    ...(summary.error ? { error: summary.error } : {}),
    ...(summary.output ? { output: summary.output } : {}),
  };
}

/** A `tool_execution` frame as a step update, or null when the frame is not one the page understands. */
export function toolExecutionStepUpdate(frame: Record<string, unknown>): (Partial<StreamStep> & { toolCallId: string }) | null {
  const toolCallId = text(frame.toolCallId);
  const phase = frame.phase as StreamStep["phase"];
  if (!toolCallId || !phase || !EXECUTION_PHASES.has(phase)) return null;
  const riskLevel = text(frame.commandRisk) ?? text(frame.effectiveRisk);
  return {
    toolCallId,
    auto: true,
    phase,
    state: phase === "completed" ? "succeeded" : phase === "failed" ? "failed" : phase === "awaiting_review" ? "awaiting" : "running",
    ...(text(frame.actionId) ? { actionId: text(frame.actionId) } : {}),
    ...(text(frame.commandRequestId) ? { commandRequestId: text(frame.commandRequestId) } : {}),
    ...(riskLevel ? { riskLevel } : {}),
    ...(text(frame.decisionSource) ? { decisionSource: text(frame.decisionSource) } : {}),
    ...(typeof frame.exitCode === "number" ? { exitCode: frame.exitCode } : {}),
  };
}

/** A `tool_approval_needed` frame as the card it asks for. */
export function approvalFromFrame(frame: Record<string, unknown>): ToolApprovalNeeded {
  const approval = frame as unknown as ToolApprovalNeeded;
  const riskReasons = parseRiskReasons(frame.riskReasons);
  return {
    toolCallId: approval.toolCallId,
    actionId: approval.actionId,
    ...(text(frame.createdAt) ? { createdAt: text(frame.createdAt) } : {}),
    actionName: approval.actionName,
    actionType: approval.actionType,
    riskLevel: approval.riskLevel,
    effectiveRisk: approval.effectiveRisk,
    params: approval.params && typeof approval.params === "object" ? approval.params : {},
    server: approval.server ?? null,
    ...(riskReasons.length > 0 ? { riskReasons } : {}),
    ...(frame.denylisted === true ? { denylisted: true } : {}),
    ...(typeof frame.willExecuteInline === "boolean" ? { willExecuteInline: frame.willExecuteInline } : {}),
    ...(text(frame.autoDeclineReason) ? { autoDeclineReason: text(frame.autoDeclineReason) } : {}),
  };
}

/** One `data:` line's JSON, or null for comments, other fields and blank keep-alive lines. */
function sseData(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  return trimmed.slice(5).trimStart();
}

export type IncompleteReply = { content: string; reasoning: string };

type FrameHandlers = {
  convIdAtSend: string;
  model: string | null;
  t: TFn;
  current: () => boolean;
  setStreamContent: (content: string) => void;
  setStreamReasoning: (reasoning: string) => void;
  setStreamWriting: (writing: boolean) => void;
  setStreamSteps: Dispatch<SetStateAction<StreamStep[]>>;
  setPendingApprovals: Dispatch<SetStateAction<ToolApprovalNeeded[]>>;
  onToolExecution: (event: ToolExecutionEvent) => void;
  onDone: (message: Message) => void;
  onError: (error: string, partial: IncompleteReply) => void;
};

/** Read one generation's SSE frames, keeping text and reasoning local until the turn ends. */
export async function readChatFrames(reader: ReadableStreamDefaultReader<Uint8Array>, {
  convIdAtSend, model, t, current, setStreamContent, setStreamReasoning, setStreamWriting,
  setStreamSteps, setPendingApprovals, onToolExecution, onDone, onError,
}: FrameHandlers) {
  let receivedTerminalFrame = false;
  let finalContent = "";
  let finalReasoning = "";

  const applyFrame = (parsed: Record<string, unknown>) => {
    switch (parsed.type) {
      case "content":
      case "delta": {
        const chunk = typeof parsed.content === "string" ? parsed.content : typeof parsed.delta === "string" ? parsed.delta : "";
        if (!chunk) return;
        finalContent += chunk;
        setStreamContent(finalContent);
        setStreamWriting(false);
        return;
      }
      case "progress": {
        // The tools ran; the model is writing the next part of its answer, which starts on its own line.
        if (parsed.phase !== "writing_answer") return;
        if (finalContent && !finalContent.endsWith("\n")) {
          finalContent += "\n\n";
          setStreamContent(finalContent);
        }
        setStreamWriting(true);
        return;
      }
      case "retract": {
        // A grant was lost while this text was written: it is withdrawn, and the error frame that follows says why.
        finalContent = "";
        finalReasoning = "";
        setStreamContent("");
        setStreamReasoning("");
        setStreamWriting(false);
        return;
      }
      case "reasoning": {
        if (typeof parsed.content !== "string") return;
        finalReasoning += parsed.content;
        setStreamReasoning(finalReasoning);
        return;
      }
      case "heartbeat":
        // Keep-alive while a command runs inline: nothing to show, nothing to reset.
        return;
      case "done": {
        receivedTerminalFrame = true;
        const assistantMsg: Message = {
          id: `stream-${randomId()}`,
          conversationId: convIdAtSend,
          role: "assistant",
          content: finalContent || t("aiPage.noResponse"),
          reasoningContent: finalReasoning || null,
          imageUrls: "[]",
          model,
          inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : null,
          outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : null,
          latencyMs: typeof parsed.latencyMs === "number" ? parsed.latencyMs : null,
          createdAt: new Date().toISOString(),
        };
        onDone(assistantMsg);
        return;
      }
      case "error": {
        receivedTerminalFrame = true;
        const error =
          typeof parsed.error === "string" && parsed.error
            ? parsed.error
            : t("aiPage.requestFailed");
        onError(error, { content: finalContent, reasoning: finalReasoning });
        return;
      }
      case "tool_call": {
        const tc = parsed.toolCall as ToolCallEvent | undefined;
        if (!tc?.id) return;
        setStreamSteps((prev) => upsertStreamStep(prev, {
          toolCallId: tc.id,
          actionType: tc.actionType,
          name: tc.actionName,
          // Whether it runs or waits is not decided yet: the next frame about it says so.
          state: tc.autoApproved ? "running" : "proposed",
          riskLevel: tc.riskLevel,
        }));
        return;
      }
      case "tool_result": {
        const update = toolResultStepUpdate(parsed);
        setStreamSteps((prev) => upsertStreamStep(prev, update));
        return;
      }
      case "tool_execution": {
        const update = toolExecutionStepUpdate(parsed);
        if (!update) return;
        setStreamSteps((prev) => upsertStreamStep(prev, update));
        const actionId = text(parsed.actionId);
        if (actionId && current()) {
          onToolExecution({
            conversationId: convIdAtSend,
            toolCallId: update.toolCallId,
            actionId,
            commandRequestId: text(parsed.commandRequestId) ?? null,
            phase: update.phase!,
            ...(text(parsed.effectiveRisk) ? { effectiveRisk: text(parsed.effectiveRisk) } : {}),
            ...(text(parsed.decisionSource) ? { decisionSource: text(parsed.decisionSource) } : {}),
            ...(typeof parsed.exitCode === "number" ? { exitCode: parsed.exitCode } : {}),
          });
        }
        return;
      }
      case "tool_approval_needed": {
        const approval = approvalFromFrame(parsed);
        if (!approval.actionId) return;
        setPendingApprovals((prev) => [...prev.filter((item) => item.actionId !== approval.actionId), approval]);
        setStreamSteps((prev) => upsertStreamStep(prev, {
          toolCallId: approval.toolCallId,
          actionType: approval.actionType,
          name: approval.actionName,
          state: "awaiting",
          riskLevel: approvalRiskDisplay(approval, null).risk,
          actionId: approval.actionId,
        }));
        return;
      }
      default:
        return;
    }
  };
  const applyLine = (line: string) => {
    const data = sseData(line);
    if (data === null || data === "") return;
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed && typeof parsed === "object") applyFrame(parsed as Record<string, unknown>);
    } catch {
      // Skip malformed SSE chunk
    }
  };

  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (!current()) { await reader.cancel(); break; }
    if (done) {
      // A last frame without its blank line still counts.
      buffer += decoder.decode();
      if (buffer.trim()) applyLine(buffer);
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) applyLine(line);
  }
  // The response ended without its "done" or "error": the answer is not
  // complete. Ending quietly cleared the text already on screen.
  if (!receivedTerminalFrame) {
    onError(t("aiPage.streamIncomplete"), { content: finalContent, reasoning: finalReasoning });
  }
}
