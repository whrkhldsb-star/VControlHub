import { interpolate, type Locale } from "@/lib/i18n/core";
import * as requests from "@/lib/i18n/dictionaries/requests-page";
import { serviceTranslations } from "@/lib/i18n/service-translations";
import { decodeStructuredMessage, encodeStructuredMessage, type StructuredMessage } from "@/lib/i18n/structured-message";

type LogCode = `requestsPage.log.${string}`;

export function commandLog(code: LogCode, params?: StructuredMessage["params"]) {
  return encodeStructuredMessage({ code, params });
}

export function approvedEndpointLog(server: { username: string; host: string; port: number }) {
  return commandLog("requestsPage.log.endpoint", { endpoint: `${server.username}@${server.host}:${server.port}` });
}

// Older journal rows have only the complete system sentence. Match whole entries, never output tails.
const historical: Array<[RegExp, LogCode, ...string[]]> = [
  [/^Approved endpoint (.+@.+:\d+)$/, "requestsPage.log.endpoint", "endpoint"],
  [/^Command completed on (.+ \(.+:\d+\)) with exit code (\d+)\.$/, "requestsPage.log.completed", "target", "exitCode"],
  [/^Command failed on (.+ \(.+:\d+\)) with exit code (-?\d+)\.$/, "requestsPage.log.failed", "target", "exitCode"],
  [/^Command on (.+) was cancelled by the operator\.$/, "requestsPage.log.cancelled", "target"],
  [/^Command on (.+) was stopped by the platform: its cancellation state could not be read from the database\. The remote process may still be running\.$/, "requestsPage.log.stopped", "target"],
  [/^Agent execution on (.+)\.$/, "requestsPage.log.agent", "target"],
  [/^Agent unavailable on (.+); falling back to direct SSH\.$/, "requestsPage.log.fallback", "target"],
  [/^Agent unavailable on (.+); Windows nodes have no SSH fallback channel\.$/, "requestsPage.log.windows", "target"],
  [/^Command executor threw on (.+ \(.+:\d+\)): (.+)$/, "requestsPage.log.targetError", "target", "error"],
  [/^Skipped SSH for (.+): target\/request already terminal \(.+\)\.$/, "requestsPage.log.terminal", "target"],
  [/^Background SSH execution stopped because the operator cancelled the command request\.$/, "requestsPage.log.stoppedByOperator"],
  [/^Background SSH execution completed (\d+)\/(\d+) targets\.$/, "requestsPage.log.all", "completed", "total"],
  [/^Background SSH execution only completed (\d+)\/(\d+) targets; please check failed node logs\.$/, "requestsPage.log.partial", "completed", "total"],
  [/^Background SSH execution failed; (\d+) targets all incomplete\.$/, "requestsPage.log.none", "total"],
  [/^Background SSH execution found no executable targets\.$/, "requestsPage.log.empty"],
  [/^Command background executor failed: (.+)$/, "requestsPage.log.executorError", "error"],
  [/^Background rollout halted \((\w+)\): completed (\d+)\/(\d+) targets, skipped (\d+) queued target\(s\)\.$/, "requestsPage.log.halted", "reason", "completed", "total", "skipped"],
  [/^Rollout halted \((\w+)\); skipped (\d+) unreserved queued target\(s\)\.$/, "requestsPage.log.skipped", "reason", "skipped"],
  [/^Command cancellation requested by .+; signalled (\d+) local transports; awaiting executor acknowledgement for running targets\.$/, "requestsPage.log.cancelling", "count"],
  [/^Approved but not-yet-running command detected: maintenance worker .+ has re-claimed it and placed it in the background SSH execution queue\.$/, "requestsPage.log.requeued"],
  [/^Stale executor .+ fenced at epoch \d+; resuming (\d+) queued target\(s\)\.$/, "requestsPage.log.resuming", "count"],
  [/^Stale RUNNING command recovered at epoch \d+ \(previous executor .+\): settled as (\w+) \((\w+)\)\.$/, "requestsPage.log.recoveredHalt", "status", "reason"],
  [/^Stale RUNNING command recovered at epoch \d+ \(previous executor .+\): settled as (\w+)\.$/, "requestsPage.log.recovered", "status"],
  [/^Stale RUNNING command detected: background executor .+; automatically archived as (\w+) based on target status\.$/, "requestsPage.log.archived", "status"],
  [/^Stale RUNNING command detected: background executor .+, likely lost during service restart; automatically recovered to FAILED to avoid the task center being stuck long-term\.$/, "requestsPage.log.lost"],
];

function historicalEvent(summary: string): StructuredMessage | null {
  for (const [pattern, code, ...names] of historical) {
    const match = pattern.exec(summary);
    if (match) return { code, params: Object.fromEntries(names.map((name, i) => [name, match[i + 1]!])) };
  }
  return null;
}

const fixedMessages = [
  "backend.command.enqueuedFromCreate", "backend.command.enqueuedFromApproval", "backend.command.rejectedSummary",
  "backend.command.connectionChanged", "backend.scheduled-task.requestSuperseded",
];

/** Call only for visible ExecutionLog.summary values, before mixing them with any server output. */
export function localizeCommandLog(summary: string, locale: Locale): string {
  for (const key of fixedMessages) {
    if (summary === serviceTranslations.zh[key] || summary === serviceTranslations.en[key]) return serviceTranslations[locale][key]!;
  }
  const event = decodeStructuredMessage(summary) ?? historicalEvent(summary);
  if (!event?.code.startsWith("requestsPage.log.")) return summary;
  const catalog = requests[locale];
  const template = catalog[event.code];
  if (!template) return summary;
  const params = { ...event.params };
  if (params.reason) params.reason = catalog[`requestsPage.halt.${params.reason}`] ?? params.reason;
  if (params.status) params.status = catalog[`requestsPage.status.${params.status}`] ?? params.status;
  return interpolate(template, params);
}
