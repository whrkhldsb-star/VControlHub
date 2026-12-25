import { isRecord } from "@/lib/type-guards";
import { localizeJobEventMessage } from "@/lib/i18n/structured-message";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { localizeStoredSentence, localizeStructuredText } from "@/lib/i18n/stored-sentences";
import type { SessionPayload } from "@/lib/auth/session";
import { listJobEvents, type ListJobEventsOptions } from "@/lib/job/events";
import { FILE_OPERATION_JOB_TYPE } from "@/lib/files/operation-schema";
import { projectFileOperationEvents } from "@/lib/files/operation-job";

export async function listVisibleJobEvents(
  job: { id: string; type: string }, session: SessionPayload, options: Omit<ListJobEventsOptions, "jobId">,
) {
  const raw = await listJobEvents({ jobId: job.id, ...options });
  const events = job.type === FILE_OPERATION_JOB_TYPE ? await projectFileOperationEvents(raw, session) : raw;
  const locale = currentCopyLocale() ?? "zh";
  const resultField = job.type === "playbook.run" ? "summary" : job.type === "quick_service.lifecycle" ? "logPreview" : null;
  function visiblePayload(payload: unknown) {
    if (!resultField || !isRecord(payload)) return payload;
    const value = payload[resultField];
    return typeof value === "string" ? { ...payload, [resultField]: localizeStoredSentence(value, locale) } : payload;
  }
  return {
    jobId: job.id,
    events: events.map((event) => ({
      id: event.id,
      jobId: event.jobId,
      type: event.type,
      level: event.level,
      message: localizeStructuredText(event.message, locale) ?? localizeStoredSentence(localizeJobEventMessage(event, locale), locale),
      workerId: event.workerId,
      payload: visiblePayload(event.payload),
      createdAt: event.createdAt instanceof Date ? event.createdAt.toISOString() : event.createdAt,
    })),
  };
}
