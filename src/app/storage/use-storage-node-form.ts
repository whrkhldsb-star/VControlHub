"use client";

import { redirectForSession } from "@/app/account/password/redirect-for-session";
import { startTransition, useState } from "react";
import { useRouter } from "next/navigation";
import { useSessionGate } from "@/lib/auth/session-context";
import { api } from "@/lib/http/api-client";
import { thrownActionMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";

type NodeResult = { success?: string; error?: string };
type Operation = "create" | "update" | "delete";

function nodeBody(form: FormData, editing: boolean) {
  const field = (name: string) => String(form.get(name) ?? "").trim();
  const driver = field("driver").toUpperCase();
  const webdav = findStorageDriverCapabilities(driver)?.rootIdentity === "endpoint-config" && form.has("webdavUrl");
  const authType = field("webdavAuthType") || "basic";
  const webdavConfig = webdav ? {
    url: field("webdavUrl"),
    authType,
    ...(authType === "basic"
      ? { username: field("webdavUsername"), password: form.get("webdavPassword") ?? "" }
      : { token: form.get("webdavToken") ?? "" }),
  } : undefined;

  // Missing controls leave the stored value untouched. A submitted blank clears the binding.
  function connectionField(name: string) {
    if (!form.has(name)) return undefined;
    return field(name) || (editing ? null : undefined);
  }
  return {
    name: field("name") || undefined,
    basePath: field("basePath") || undefined,
    driver: driver || undefined,
    webdavConfig,
    serverId: connectionField("serverId"),
    host: connectionField("host"),
    username: connectionField("username"),
    port: field("port") || undefined,
    directAccessMode: field("directAccessMode") || undefined,
    publicBaseUrl: form.has("publicBaseUrl") ? field("publicBaseUrl") : undefined,
    directAccessExpiresSeconds: form.has("directAccessExpiresSeconds") ? field("directAccessExpiresSeconds") || 300 : undefined,
    // A checked box follows the hidden "off" field in the edit form.
    isDefault: form.has("isDefault") ? form.getAll("isDefault").includes("on") : undefined,
  };
}

export function useStorageNodeForm(operation: Operation) {
  const { t } = useI18n();
  const router = useRouter();
  const { currentTeamId } = useSessionGate();
  const [state, setState] = useState<NodeResult>({});

  async function submit(form: FormData) {
    const options = { expectedTeamId: currentTeamId };
    const url = `/api/storage/nodes/${encodeURIComponent(String(form.get("storageNodeId") ?? ""))}`;
    try {
      let result: NodeResult;
      if (operation === "create") {
        result = await api.post<NodeResult>("/api/storage/nodes", nodeBody(form, false), options);
      } else if (operation === "update") {
        result = await api.patch<NodeResult>(url, nodeBody(form, true), options);
      } else {
        result = await api.delete<NodeResult>(url, options);
      }
      startTransition(() => setState(result));
      router.refresh();
    } catch (error) {
      if (redirectForSession(error, router)) return;
      const message = thrownActionMessage(error, t, t(`storagePage.action.${operation}NodeFailed`));
      startTransition(() => setState({ error: message }));
    }
  }

  return [state, submit] as const;
}
