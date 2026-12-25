import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import type { PlaybookStepResult } from "./types";

export function playbookProgress(index: number, total: number, label: string, status: PlaybookStepResult["status"]) {
  return encodeStructuredMessage({
    code: "backend.stored.playbookStep",
    params: { index: index + 1, total, label, status: encodeStructuredMessage({ code: `backend.stored.step.${status}` }) },
  });
}

export function playbookSummary(results: PlaybookStepResult[], total: number, dryRun: boolean) {
  if (dryRun) {
    const planned = results.filter(result => result.status === "dry_run").length;
    return encodeStructuredMessage({ code: "backend.stored.playbookDryRun", params: { planned, total } });
  }
  const ok = results.filter(result => result.status === "ok").length;
  const failed = results.filter(result => result.status === "failed").length;
  return encodeStructuredMessage(failed
    ? { code: "backend.stored.playbookStepsFailed", params: { ok, total, failed } }
    : { code: "backend.stored.playbookSteps", params: { ok, total } });
}
