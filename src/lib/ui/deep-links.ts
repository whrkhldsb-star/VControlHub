/**
 * Canonical cross-page deep-link builders so every producer page, toast action,
 * GlobalSearch task item, and test emits the exact same query-parameter format.
 */

export function backupRecordHref(id: string): string {
  const encoded = encodeURIComponent(id);
  return `/backups?record=${encoded}#backup-${encoded}`;
}

export function downloadTaskHref(id: string): string {
  return `/downloads?taskId=${encodeURIComponent(id)}`;
}

export function commandRequestHref(requestId: string): string {
  return `/requests?requestId=${encodeURIComponent(requestId)}`;
}

export function deploymentRunHref(deploymentId: string): string {
  return `/deployments?deploymentId=${encodeURIComponent(deploymentId)}`;
}

export function directCommandHref(options?: {
  serverId?: string;
  snippetId?: string;
  fromRequestId?: string;
  /** Of that request, only the servers where it failed. */
  onlyFailed?: boolean;
}): string {
  const params = new URLSearchParams();
  if (options?.serverId) params.set("serverId", options.serverId);
  if (options?.snippetId) params.set("snippetId", options.snippetId);
  if (options?.fromRequestId) params.set("fromRequestId", options.fromRequestId);
  if (options?.onlyFailed) params.set("targets", "failed");
  const query = params.toString();
  return query ? `/commands?${query}` : "/commands";
}

/** The file manager on this storage node, in this folder (its root when left out). */
export function folderHref(nodeId: string, folder?: string): string {
  return `/files?nodeId=${encodeURIComponent(nodeId)}${folder ? `&path=${encodeURIComponent(folder)}` : ""}`;
}

/** The node status page with this server first and its last day drawn. */
export function nodeStatusHref(serverId: string): string {
  return `/vps-status?server=${encodeURIComponent(serverId)}`;
}

/** The containers page with this server chosen. */
export function dockerHref(serverId: string): string {
  return `/docker?server=${encodeURIComponent(serverId)}`;
}

/** The services of this server. */
export function serverServicesHref(serverId: string): string {
  return `/servers/${encodeURIComponent(serverId)}/services`;
}

/** The server inventory with this server's details open. */
export function serverDetailsHref(serverId: string, backupRecordId?: string): string {
  const backup = backupRecordId ? "#vps-backup-record-" + encodeURIComponent(backupRecordId) : "";
  return `/servers?serverId=${encodeURIComponent(serverId)}${backup}`;
}

/** A new assistant conversation pinned to this server, its first question already typed. */
export function askAiHref(question: string, serverId?: string): string {
  const params = new URLSearchParams({ q: question });
  if (serverId) params.set("server", serverId);
  return `/ai?${params.toString()}`;
}

export function aiConversationHref(conversationId: string, actionId?: string): string {
  const params = new URLSearchParams({ c: conversationId });
  if (actionId) params.set("action", actionId);
  return `/ai?${params.toString()}`;
}

export function operationTaskHref(taskId: string): string {
  return `/operation-tasks?task=${encodeURIComponent(taskId)}`;
}

export function aiProvidersHref(): string {
  return "/ai?panel=providers";
}

export function userCreateHref(teamId?: string | null): string {
  if (teamId) {
    return `/users?create=1&teamId=${encodeURIComponent(teamId)}`;
  }
  return "/users?create=1";
}

export function apiTokenCreateHref(): string {
  return "/api-tokens?create=1";
}

/**
 * The playbooks page filtered to one playbook and showing it (`q` fills the page's search box, `highlight` brings
 * the card into view and marks it). A search hit used to open the bare list, with the playbook somewhere in it.
 */
export function playbookHref(playbookId: string, name?: string): string {
  const params = new URLSearchParams();
  if (name) params.set("q", name);
  params.set("highlight", playbookId);
  return `/playbooks?${params.toString()}`;
}
