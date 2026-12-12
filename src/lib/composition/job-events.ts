import { projectPlaybookJobMessage } from "@/lib/playbook/legacy-messages";
import type { SessionPayload } from "@/lib/auth/session";
import { listJobEvents, type ListJobEventsOptions } from "@/lib/job/events";
import { FILE_OPERATION_JOB_TYPE } from "@/lib/files/operation-schema";
import { projectFileOperationEvents } from "@/lib/files/operation-job";

export async function listVisibleJobEvents(
  job: { id: string; type: string }, session: SessionPayload, options: Omit<ListJobEventsOptions, "jobId">,
) {
  const raw = await listJobEvents({ jobId: job.id, ...options });
  const events = job.type === FILE_OPERATION_JOB_TYPE ? await projectFileOperationEvents(raw, session) : raw;
  return {
    jobId: job.id,
    events: events.map((event) => ({
      id: event.id,
      jobId: event.jobId,
      type: event.type,
      level: event.level,
      message: projectPlaybookJobMessage(job.type, event.type, event.message),
      workerId: event.workerId,
      payload: event.payload,
      createdAt: event.createdAt instanceof Date ? event.createdAt.toISOString() : event.createdAt,
    })),
  };
}
