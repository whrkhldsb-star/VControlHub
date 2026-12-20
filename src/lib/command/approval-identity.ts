import { createHash, randomUUID } from "node:crypto";

export const manualRunKeyPrefix = "scheduled-task:retry:";

export function manualRunPrefix(initiatorId: string) {
  return manualRunKeyPrefix + encodeURIComponent(initiatorId) + ":";
}

/**
 * The request keeps its plan author as requester. Only the internal producer can mint this key. Given the operation
 * a confirmation carries, it is the same key each time that confirmation is sent, within one customer.
 */
export function manualRunKey(initiatorId: string, operation?: { teamId: string | null; id: string }) {
  const suffix = operation ? createHash("sha256").update(JSON.stringify([operation.teamId, operation.id])).digest("hex") : randomUUID();
  return manualRunPrefix(initiatorId) + suffix;
}

export function manualRunInitiator(key: string | null) {
  if (!key?.startsWith(manualRunKeyPrefix)) return null;
  const end = key.lastIndexOf(":");
  if (end < manualRunKeyPrefix.length) return null;
  try { return decodeURIComponent(key.slice(manualRunKeyPrefix.length, end)) || null; }
  catch { return null; }
}

export const approvalEndpointSelect = {
  host: true, port: true, username: true, hostKeySha256: true, managementMode: true,
  agentTokenHash: true, teamId: true, operatingSystem: true, connectionType: true, sshKeyId: true,
} as const;

type ServerEndpoint = { [K in Exclude<keyof typeof approvalEndpointSelect, "port" | "sshKeyId">]: string | null } & { port: number; sshKeyId?: string | null };

function endpointIdentity(targetId: string, server: ServerEndpoint) {
  return [targetId, server.host, server.port, server.username, server.hostKeySha256,
    server.managementMode, server.agentTokenHash, server.teamId, server.operatingSystem, server.connectionType];
}

const digest = (identity: ReturnType<typeof endpointIdentity>) => createHash("sha256").update(JSON.stringify(identity)).digest("hex");

/** An immutable, per-target receipt in the request's existing execution journal. */
export function approvalReceiptId(targetId: string, server: ServerEndpoint) {
  return "approval-v2-" + digest([...endpointIdentity(targetId, server), server.sshKeyId ?? null]);
}

export function matchingApprovalReceiptIds(targetId: string, server: ServerEndpoint) {
  const identity = endpointIdentity(targetId, server);
  const keyBound = digest([...identity, server.sshKeyId ?? null]);
  // The transitional, unversioned key-bound receipt proves the same identity as v2.
  const ids = ["approval-v2-" + keyBound, "approval-" + keyBound];
  // Original (v1) receipts omitted the key. Never infer its identity from the key assigned today.
  if (server.connectionType === "PASSWORD" && server.sshKeyId === null) ids.push("approval-" + digest(identity));
  return ids;
}
