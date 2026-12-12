export const HUB_HOST_INSTANCE_KEY = "hub-host";
export const QUICK_SERVICE_JOB_TYPE = "quick_service.lifecycle";

/** Older remote lifecycle jobs identified the host only by their instance key. */
export function quickServiceJobServerId(payload: { serverId?: unknown; instanceKey?: unknown }) {
  if (payload.serverId === null) return null;
  if (typeof payload.serverId === "string" && payload.serverId.trim()) return payload.serverId.trim();
  const key = typeof payload.instanceKey === "string" ? payload.instanceKey.trim() : "";
  return key && key !== HUB_HOST_INSTANCE_KEY ? key : null;
}
