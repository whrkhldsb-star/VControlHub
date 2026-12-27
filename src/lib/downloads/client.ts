"use client";

import { api } from "@/lib/http/api-client";

export function createDownloads(payload: Record<string, unknown>) {
  return api.post<{ taskId: string; count: number }>("/api/downloads", payload);
}

export function cancelDownload(id: string) {
  return api.delete(`/api/downloads?taskId=${encodeURIComponent(id)}`);
}

export function retryDownload(retryTaskId: string) {
  return createDownloads({ retryTaskId });
}
