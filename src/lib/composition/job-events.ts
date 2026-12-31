import { isRecord } from "@/lib/type-guards";
import { localizeJobEventMessage } from "@/lib/i18n/structured-message";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { localizeStoredSentence, localizeStructuredText } from "@/lib/i18n/stored-sentences";
import type { SessionPayload } from "@/lib/auth/session";
import { listJobEvents, type ListJobEventsOptions } from "@/lib/job/events";
import { FILE_OPERATION_JOB_TYPE } from "@/lib/files/operation-schema";
import { projectFileOperationEvents } from "@/lib/files/operation-job";
import { remediationEvidence } from "@/lib/operation-task/service";
import { withoutDownloadUrls } from "@/lib/text/download-source";

/** Older download events can quote the link in their title, a nested result or a worker diagnostic. */
function downloadEventPayload(value: unknown): unknown {
  if (typeof value === "string") return withoutDownloadUrls(value);
  if (Array.isArray(value)) return value.map(downloadEventPayload);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [withoutDownloadUrls(key), downloadEventPayload(item)]));
}

export async function listVisibleJobEvents(
  job: { id: string; type: string }, session: SessionPayload, options: Omit<ListJobEventsOptions, "jobId">,
) {
  const raw = await listJobEvents({ jobId: job.id, ...options });
  const events = job.type === FILE_OPERATION_JOB_TYPE ? await projectFileOperationEvents(raw, session) : raw;
  const locale = currentCopyLocale() ?? "zh";
  const download = job.type === "download.execute";
  function visibleMessage(event: (typeof events)[number]) {
    const text = localizeStructuredText(event.message, locale) ?? localizeStoredSentence(localizeJobEventMessage(event, locale), locale);
    return download ? withoutDownloadUrls(text) : text;
  }
  const resultField = job.type === "playbook.run" ? "summary" : job.type === "quick_service.lifecycle" ? "logPreview" : null;
  function visiblePayload(payload: unknown) {
    if (download) return downloadEventPayload(payload);
    if (!resultField || !isRecord(payload)) return payload;
    const value = payload[resultField];
    return typeof value === "string" ? { ...payload, [resultField]: localizeStoredSentence(value, locale) } : payload;
  }
  const remediation = job.type === "playbook.run" && !options.beforeId ? await remediationEvidence(job.id, session) : null;
  return {
    jobId: job.id,
    ...(remediation && { remediation }),
    events: events.map((event) => ({
      id: event.id,
      jobId: event.jobId,
      type: event.type,
      level: event.level,
      message: visibleMessage(event),
      workerId: event.workerId,
      payload: visiblePayload(event.payload),
      createdAt: event.createdAt instanceof Date ? event.createdAt.toISOString() : event.createdAt,
    })),
  };
}
