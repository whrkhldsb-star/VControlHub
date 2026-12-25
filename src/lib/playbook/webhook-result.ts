import { decodeStructuredMessage } from "@/lib/i18n/structured-message";
import { z } from "zod";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { snapshotSteps } from "./step-snapshot";
import { PLAYBOOK_STEP_SUMMARY_CODES, type PlaybookStep, type PlaybookStepResult } from "./types";

type WebhookStep = Extract<PlaybookStep, { type: "call_webhook" }>;

export function projectWebhookConfig(step: WebhookStep) {
  const url = typeof step.config?.url === "string" ? URL.parse(step.config.url) : null;
  const host = url?.protocol === "https:" ? url.host : "(invalid host)";
  const method = step.config?.method;
  const safeMethod = method === "GET" || method === "POST" || method === "PUT" ? method : "(invalid method)";
  return {
    host, method: safeMethod,
    hasHeaders: Boolean(step.config?.headers && Object.keys(step.config.headers).length),
    hasBody: Boolean(step.config?.body),
    urlConfigured: Boolean(step.config?.url),
  };
}

/** Only these fields may travel from a webhook configuration or receipt into run history. */
export function describeWebhookStep(step: WebhookStep, result?: Partial<PlaybookStepResult>) {
  const { host, method } = projectWebhookConfig(step);
  const label = `webhook step ${step.id} ${method} ${host}`;
  if (result?.outcomeUnknown) return `${label}: delivery outcome unknown`;
  const status = result?.httpStatus;
  if (status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599) return `${label}: HTTP ${status}`;
  if (result?.status === "failed") {
    return result.sideEffectDispatched ? `${label}: already dispatched (at-most-once)` : `${label}: delivery failed`;
  }
  return label;
}

export function redactWebhookResult(step: PlaybookStep | undefined, result: PlaybookStepResult) {
  if (step?.type !== "call_webhook") return result;
  // Older workers wrote the full URL, including path secrets and query tokens.
  // Rebuild their text before any progress or terminal write during reclaim.
  const description = describeWebhookStep(step, result);
  const receipt = {
    stepId: result.stepId,
    ...(Number.isInteger(result.attempt) ? { attempt: result.attempt } : {}),
    status: result.status,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    ...(typeof result.httpStatus === "number" ? { httpStatus: result.httpStatus } : {}),
    ...(typeof result.outcomeUnknown === "boolean" ? { outcomeUnknown: result.outcomeUnknown } : {}),
    ...(typeof result.sideEffectDispatched === "boolean" ? { sideEffectDispatched: result.sideEffectDispatched } : {}),
  };
  if (result.status === "failed") return { ...receipt, summary: "", error: description };
  return {
    ...receipt,
    summary: result.status === "dry_run" ? `dry-run: ${description}` : description,
    ...(result.error !== undefined ? { error: description } : {}),
  };
}

// Legacy rows can contain partial receipts and arbitrary JSON. Only expose recognized
// fields; in particular a malformed timestamp must never copy transport text into the DTO.
const historyTimestamp = z.iso.datetime({ offset: true }).catch("");
const historyReceipt = z.object({
  stepId: z.string().min(1).max(64),
  status: z.enum(["running", "ok", "failed", "skipped", "dry_run"]),
  startedAt: historyTimestamp,
  completedAt: historyTimestamp,
  summary: z.string().catch(""),
  // A fixed code the page words in the reader's language; anything unrecognized is dropped, never shown.
  summaryCode: z.enum(PLAYBOOK_STEP_SUMMARY_CODES).optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  commandRequestId: z.string().optional().catch(undefined),
  httpStatus: z.number().int().min(100).max(599).optional().catch(undefined),
  outcomeUnknown: z.boolean().optional().catch(undefined),
  sideEffectDispatched: z.boolean().optional().catch(undefined),
});

export function redactRunHistory(executionState: unknown, results: unknown, errorMessage: string | null, showCommands = true) {
  const steps = snapshotSteps(executionState);
  const byId = new Map(steps.filter((step) => step?.id).map((step) => [step.id, step]));
  let rebuildParentError = !Array.isArray(results) || !steps.length || steps.some((step) => step?.type === "call_webhook" || (!showCommands && step?.type === "run_command"));
  const stepResults: PlaybookStepResult[] = [];
  for (const item of Array.isArray(results) ? results : []) {
    const receipt = historyReceipt.safeParse(item);
    if (!receipt.success) {
      rebuildParentError = true;
      continue;
    }
    const result = receipt.data;
    const step = byId.get(result.stepId);
    if (step?.type === "run_command" && !showCommands) {
      rebuildParentError = true;
      stepResults.push({ stepId: result.stepId, status: result.status, startedAt: result.startedAt, completedAt: result.completedAt, summary: result.status });
    } else if (step?.type === "run_command" && result.status === "dry_run") {
      stepResults.push({ ...result, summary: maskCommandOutput(result.summary, 2000) ?? "" });
    } else if (step?.type === "run_command" || step?.type === "send_notification" || step?.type === "call_webhook") {
      stepResults.push(redactWebhookResult(step, result));
    } else {
      rebuildParentError = true;
      // A pre-snapshot or orphan receipt could describe a webhook even if the current step is a command.
      stepResults.push({
        stepId: /^[\w-]+$/.test(result.stepId) ? result.stepId : `step-${stepResults.length + 1}`,
        status: result.status, startedAt: result.startedAt, completedAt: result.completedAt, summary: result.status,
        ...(result.error !== undefined ? { error: result.status } : {}),
      });
    }
  }
  // A parameterless system message cannot contain a webhook address or command output.
  const systemError = errorMessage && decodeStructuredMessage(errorMessage);
  if (errorMessage && rebuildParentError && (!systemError || systemError.params)) {
    // Old workers copied arbitrary transport errors to the parent, sometimes before writing a step result.
    errorMessage = stepResults.find((result) => result.status === "failed")?.error ?? "failed";
  }
  return { stepResults, errorMessage };
}
