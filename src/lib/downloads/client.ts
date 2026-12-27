"use client";

import { api } from "@/lib/http/api-client";

type RetryDownloadSource = {
  id: string;
  destinationChanged?: boolean;
  status: string;
  url: string;
  serverId: string;
  agentStorageNodeId?: string | null;
  directStorageNodeId?: string | null;
  server: { storageNode?: { id: string } | null };
  targetPath: string;
  fileName: string | null;
  category: string | null;
  maxSpeedKb: number | null;
};

export function createDownloads(payload: Record<string, unknown>) {
  return api.post<{ taskId: string; count: number }>("/api/downloads", payload);
}

export function cancelDownload(id: string) {
  return api.delete(`/api/downloads?taskId=${encodeURIComponent(id)}`);
}

/** Resolve the id under the current download ACL only when the operator confirms a retry. */
export async function retryDownload(source: RetryDownloadSource | string, unavailable: string) {
  const task = typeof source === "string"
    ? (await api.get<{ tasks: RetryDownloadSource[] }>(`/api/downloads?taskId=${encodeURIComponent(source)}`))
      .tasks.find(row => row.id === source)
    : source;
  if (!task || task.destinationChanged || (task.status !== "FAILED" && task.status !== "CANCELLED")) throw new Error(unavailable);
  return createDownloads({
    url: task.url,
    serverId: task.serverId,
    storageNodeId: task.agentStorageNodeId ?? task.directStorageNodeId ?? task.server.storageNode?.id,
    targetPath: task.targetPath,
    ...(task.fileName ? { fileName: task.fileName } : {}),
    ...(task.category ? { category: task.category } : {}),
    ...(task.maxSpeedKb ? { maxSpeedKb: task.maxSpeedKb } : {}),
  });
}
