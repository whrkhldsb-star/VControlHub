import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import type { QuickServiceJobState } from "@/lib/quick-service/job-status-query";

export type JobStateDenial = { accessDenied: true; status: 401 | 403 | 409 };

export function jobStateDenial(error: unknown): JobStateDenial | null {
  if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 409)) {
    return { accessDenied: true, status: error.status };
  }
  return null;
}

export async function readJobStates(jobIds: string[], signal: AbortSignal, expectedTeamId?: string | null):
  Promise<QuickServiceJobState[] | JobStateDenial> {
  signal.throwIfAborted();
  try {
    const { jobs } = await api.post<{ jobs: QuickServiceJobState[] }>(
      "/api/quick-services/job-states", { jobIds }, { signal, expectedTeamId },
    );
    signal.throwIfAborted();
    return jobs;
  } catch (error) {
    const denial = jobStateDenial(error);
    if (denial) return denial;
    throw error;
  }
}
