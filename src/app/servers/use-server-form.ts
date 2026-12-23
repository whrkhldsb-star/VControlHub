"use client";

import { redirectForSession } from "@/app/account/password/redirect-for-session";
import { startTransition, useState } from "react";
import { useRouter } from "next/navigation";
import { useSessionGate } from "@/lib/auth/session-context";
import { api, ApiError } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { isRecord } from "@/lib/type-guards";

export type SshKeyOption = {
  id: string;
  name: string;
  fingerprint: string;
  description: string | null;
  teamId?: string | null;
};

export type ServerActionState = {
  sshKey?: SshKeyOption;
  error?: string;
  errorField?: "host";
  success?: string;
  warning?: boolean;
  serverId?: string;
  directRdp?: boolean;
  commandReady?: boolean;
  relatedStorageCount?: number;
  /** The storage nodes that go through the server, and what deleting it does to each. */
  relatedStorage?: Array<{ name: string; fate: "deleted" | "kept" }>;
  hostKeySha256?: string;
  /** The saved pin the presented key replaces; absent on first contact. */
  previousHostKeySha256?: string;
  /** Windows agent bootstrap one-liner, shown once after issuing a token. */
  installCommand?: string;
  expiresAt?: string;
};

type Operation = "create" | "update" | "recheck" | "switch-to-agent" | "ssh-key" | "toggle" | "batch-disable" | "delete"
  | "host-key" | "direct-gateway" | "reinstall" | "install-command" | "update-native-agent";

const failureCopy: Record<Operation, string> = {
  create: "serversPage.action.createFailed",
  update: "serversPage.action.updateFailed",
  recheck: "serversPage.action.updateFailed",
  "switch-to-agent": "serversPage.action.updateFailed",
  "ssh-key": "serversPage.action.sshKeyCreateFailed",
  toggle: "serversPage.action.toggleFailed",
  "batch-disable": "serversPage.action.batchFailed",
  delete: "serversPage.action.deleteFailed",
  "host-key": "serversPage.hostKey.failed",
  "direct-gateway": "serversPage.action.directGatewayFailed",
  reinstall: "serversPage.agent.reinstallFailed",
  "install-command": "serversPage.action.agentCommandFailed",
  "update-native-agent": "serversPage.windows.updateFailed",
};

function send(operation: Operation, data: FormData, currentTeamId?: string | null) {
  const expectedTeamId = data.has("expectedTeamId")
    ? String(data.get("expectedTeamId") ?? "") || null
    : currentTeamId;
  const options = { expectedTeamId };
  const url = `/api/servers/${encodeURIComponent(String(data.get("serverId") ?? ""))}`;
  switch (operation) {
    case "create":
      return api.post<ServerActionState>("/api/servers", Object.fromEntries(data), options);
    case "update":
      return api.patch<ServerActionState>(url, Object.fromEntries(data), options);
    case "recheck":
    case "switch-to-agent":
      return api.patch<ServerActionState>(url, { operation }, options);
    case "ssh-key":
      return api.post<ServerActionState>("/api/servers/ssh-keys", data, options);
    case "toggle":
      return api.post<ServerActionState>(`${url}/toggle`, {
        enabled: data.get("enabled") === "true",
        approvedHostKeySha256: data.get("approvedHostKeySha256") ?? undefined,
      }, options);
    case "host-key":
      return api.post<ServerActionState>(`${url}/host-key`, {
        approvedHostKeySha256: data.get("approvedHostKeySha256") ?? undefined,
        confirmHostKey: data.get("confirmHostKey") === "on",
      }, options);
    case "direct-gateway":
      return api.patch<ServerActionState>(`${url}/direct-gateway`, {
        enabled: data.get("enabledDirectGateway") === "true",
        protocol: data.get("directGatewayProtocol") ?? "http",
        domain: data.get("directGatewayDomain") ?? undefined,
      }, options);
    case "batch-disable":
      return api.post<ServerActionState>("/api/servers/batch-disable", {
        serverIds: data.getAll("serverIds"), enabled: data.get("enabled") === "true",
      }, options);
    case "delete":
      return api.delete<ServerActionState>(url, {
        ...options,
        body: JSON.stringify({
          confirmDelete: data.get("confirmDelete") === "true", confirmName: data.get("confirmName") ?? undefined,
        }),
      });
    case "reinstall":
    case "update-native-agent":
      return api.post<ServerActionState>(`${url}/agent`, { operation }, options);
    case "install-command":
      // The Windows panel offers the native and the script Agent; its form names the one to install.
      return api.post<ServerActionState>(`${url}/agent`, {
        operation: data.get("installer") === "native" ? "native-install-command" : operation,
      }, options);
  }
}

export function useServerForm(operation: Operation) {
  const [state, setState] = useState<ServerActionState>({});
  const { currentTeamId } = useSessionGate();
  const router = useRouter();
  const { t } = useI18n();

  async function submit(data: FormData) {
    try {
      const result = await send(operation, data, currentTeamId);
      startTransition(() => setState(result));
      if (result.success && !result.installCommand) router.refresh();
    } catch (error) {
      if (redirectForSession(error, router)) return;
      const details = error instanceof ApiError && isRecord(error.body.details) ? error.body.details : {};
      const changed = error instanceof ApiError && error.code === "CONFLICT" && !error.body.details
        && (operation === "create" || operation === "ssh-key");
      const fallback = t(failureCopy[operation]);
      const message = error instanceof ApiError && error.code === "INTERNAL_ERROR" ? fallback : getErrorMessage(error, fallback);
      const failure: ServerActionState = {
        error: changed ? t("serversPage.action.customerScopeChanged") : message,
        ...(details.field === "host" ? { errorField: "host" } : {}),
        ...(typeof details.relatedStorageCount === "number" ? { relatedStorageCount: details.relatedStorageCount } : {}),
        ...(Array.isArray(details.relatedStorage) ? { relatedStorage: details.relatedStorage as ServerActionState["relatedStorage"] } : {}),
        ...(typeof details.hostKeySha256 === "string" ? { hostKeySha256: details.hostKeySha256 } : {}),
        ...(typeof details.previousHostKeySha256 === "string" ? { previousHostKeySha256: details.previousHostKeySha256 } : {}),
      };
      startTransition(() => setState(failure));
    }
  }

  return [state, submit, () => setState({})] as const;
}
