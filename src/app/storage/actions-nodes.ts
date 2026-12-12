"use server";

import { revalidatePath } from "next/cache";

import { auditUserAction } from "@/lib/audit/service";
import { requirePermission } from "@/lib/auth/authorization";
import { serverT, withServerActionLocale } from "@/lib/i18n/server-locale";
import { findStorageDriverCapabilities, isStorageDriverName, type StorageDriverName } from "@/lib/storage/drivers/capabilities";
import {
  checkStorageNodeHealth,
  createStorageNode,
  deleteStorageNode,
  updateStorageNode,
} from "@/lib/storage/service";

import { storagePermissionDenied, type StorageActionState } from "./actions-helpers";
import { getErrorMessage } from "@/lib/http/error-message";

function webdavConfigFromForm(formData: FormData, driver: string) {
  if (findStorageDriverCapabilities(driver)?.rootIdentity !== "endpoint-config" || !formData.has("webdavUrl")) return undefined;
  const authType = String(formData.get("webdavAuthType") ?? "basic") as "basic" | "bearer";
  return {
    url: String(formData.get("webdavUrl") ?? "").trim(),
    authType,
    ...(authType === "basic" ? {
      username: String(formData.get("webdavUsername") ?? "").trim(),
      password: String(formData.get("webdavPassword") ?? ""),
    } : { token: String(formData.get("webdavToken") ?? "") }),
  };
}

export async function pairFileAgentAction(nodeId: string) {
  return withServerActionLocale(async () => {
    const session = await requirePermission("storage:manage-node");
    if (typeof nodeId !== "string" || !nodeId.trim()) {
      throw new Error("Invalid storage node id");
    }
    const { pairFileShare } = await import("@/lib/storage/agent-file-queue");
    const token = await pairFileShare(nodeId.trim(), session);
    await auditUserAction(session.userId, "storage.agent.pair", { storageNodeId: nodeId.trim() }, undefined, session.currentTeamId);
    return token;
  });
}

export async function checkStorageNodeHealthAction(storageNodeId: string) {
  return withServerActionLocale(() => checkStorageNodeHealthActionImpl(storageNodeId));
}

async function checkStorageNodeHealthActionImpl(storageNodeId: string) {
  const session = await requirePermission("storage:manage-node").catch(storagePermissionDenied);
  if ("error" in session) return { error: session.error };

  const t = await serverT();
  if (typeof storageNodeId !== "string" || !storageNodeId.trim()) {
    return { error: t("storagePage.action.healthCheckFailed") };
  }
  try {
    const result = await checkStorageNodeHealth(storageNodeId.trim(), session);
    revalidatePath("/storage");
    revalidatePath("/files");
    const statusLabel = result.healthStatus === "HEALTHY"
      ? t("storagePage.action.healthCheckCompletedHealthy")
      : t("storagePage.action.healthCheckCompletedError");
    return {
      success: t("storagePage.action.healthCheckCompleted", { status: result.transport ? `${statusLabel} · ${result.transport}` : statusLabel }),
      health: result,
    } satisfies StorageActionState & {
      health: Awaited<ReturnType<typeof checkStorageNodeHealth>>;
    };
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.healthCheckFailed")),
    } satisfies StorageActionState;
  }
}

export async function createStorageNodeAction(
  _prev: StorageActionState | null,
  formData: FormData,
) {
  return withServerActionLocale(() => createStorageNodeActionImpl(_prev, formData));
}

async function createStorageNodeActionImpl(
  _prev: StorageActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("storage:manage-node").catch(storagePermissionDenied);
  if ("error" in session) return { error: session.error };

  const t = await serverT();
  try {
    const driver = String(formData.get("driver") ?? "LOCAL").toUpperCase() as StorageDriverName;
    const portRaw = String(formData.get("port") ?? "").trim();
    const serverIdRaw = String(formData.get("serverId") ?? "").trim();
    const hostRaw = String(formData.get("host") ?? "").trim();
    const usernameRaw = String(formData.get("username") ?? "").trim();

    const node = await createStorageNode(
      {
        name: String(formData.get("name") ?? ""),
        driver,
        webdavConfig: webdavConfigFromForm(formData, driver),
        isDefault: String(formData.get("isDefault") ?? "") === "on",
        basePath: String(formData.get("basePath") ?? ""),
        directAccessMode: String(formData.get("directAccessMode") ?? "PROXY") as
          | "PROXY"
          | "DIRECT"
          | "AUTO",
        publicBaseUrl:
          String(formData.get("publicBaseUrl") ?? "").trim() || undefined,
        directAccessExpiresSeconds: Number(
          String(formData.get("directAccessExpiresSeconds") ?? "300").trim() ||
            300,
        ),
        serverId: serverIdRaw || undefined,
        host: hostRaw || undefined,
        port: portRaw ? Number(portRaw) : undefined,
        username: usernameRaw || undefined,
      },
      session,
    );

    await auditUserAction(
      session.userId,
      "storage.node.create",
      { storageNodeId: node.id, name: node.name, driver: node.driver },
      undefined,
      session.currentTeamId,
    );

    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/storage");
    revalidatePath("/files");

    return { success: t("storagePage.action.createNodeSuccess") } satisfies StorageActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.createNodeFailed")),
    } satisfies StorageActionState;
  }
}

export async function updateStorageNodeAction(
  _prev: StorageActionState | null,
  formData: FormData,
) {
  return withServerActionLocale(() => updateStorageNodeActionImpl(_prev, formData));
}

async function updateStorageNodeActionImpl(
  _prev: StorageActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("storage:manage-node").catch(storagePermissionDenied);
  if ("error" in session) return { error: session.error };

  const t = await serverT();
  try {
    const storageNodeId = String(formData.get("storageNodeId") ?? "").trim();
    const driver = String(formData.get("driver") ?? "").trim().toUpperCase();
    const portRaw = String(formData.get("port") ?? "").trim();
    const serverIdRaw = String(formData.get("serverId") ?? "").trim();
    const hostRaw = String(formData.get("host") ?? "").trim();
    const usernameRaw = String(formData.get("username") ?? "").trim();
    // The edit form sends a hidden "off" ahead of the checkbox so an
    // unticked box still says something: a ticked one sends both values.
    const isDefaultValues = formData.getAll("isDefault").map((value) => String(value).trim());
    const isDefaultRaw = isDefaultValues.includes("on") ? "on" : isDefaultValues.includes("off") ? "off" : "";

    if (!storageNodeId) {
      return { error: t("storagePage.action.missingNodeParam") } satisfies StorageActionState;
    }

    // Only touch optional/driver-specific fields when the form actually submitted them.
    // LOCAL edit UI omits SFTP fields; forcing null/"" would wipe host/username/public URL.
    const has = (key: string) => formData.has(key);
    await updateStorageNode(
      {
        storageNodeId,
        name: String(formData.get("name") ?? "").trim() || undefined,
        driver: isStorageDriverName(driver) ? driver : undefined,
        webdavConfig: webdavConfigFromForm(formData, driver),
        basePath: String(formData.get("basePath") ?? "").trim() || undefined,
        directAccessMode: ["PROXY", "DIRECT", "AUTO"].includes(
          String(formData.get("directAccessMode") ?? ""),
        )
          ? (String(formData.get("directAccessMode")) as
              | "PROXY"
              | "DIRECT"
              | "AUTO")
          : undefined,
        ...(has("publicBaseUrl")
          ? { publicBaseUrl: String(formData.get("publicBaseUrl") ?? "").trim() }
          : {}),
        ...(has("directAccessExpiresSeconds")
          ? {
              directAccessExpiresSeconds: Number(
                String(formData.get("directAccessExpiresSeconds") ?? "").trim() || 300,
              ),
            }
          : {}),
        isDefault:
          isDefaultRaw === "on"
            ? true
            : isDefaultRaw === "off"
              ? false
              : undefined,
        ...(has("serverId") ? { serverId: serverIdRaw || null } : {}),
        ...(has("host") ? { host: hostRaw || null } : {}),
        ...(has("port") ? { port: portRaw ? Number(portRaw) : undefined } : {}),
        ...(has("username") ? { username: usernameRaw || null } : {}),
      },
      session,
    );

    await auditUserAction(
      session.userId,
      "storage.node.update",
      { storageNodeId },
      undefined,
      session.currentTeamId,
    );

    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/storage");
    revalidatePath("/files");

    return { success: t("storagePage.action.updateNodeSuccess") } satisfies StorageActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.updateNodeFailed")),
    } satisfies StorageActionState;
  }
}

export async function deleteStorageNodeAction(
  _prev: StorageActionState | null,
  formData: FormData,
) {
  return withServerActionLocale(() => deleteStorageNodeActionImpl(_prev, formData));
}

async function deleteStorageNodeActionImpl(
  _prev: StorageActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("storage:manage-node").catch(storagePermissionDenied);
  if ("error" in session) return { error: session.error };

  const t = await serverT();
  try {
    const storageNodeId = String(formData.get("storageNodeId") ?? "").trim();

    if (!storageNodeId) {
      return { error: t("storagePage.action.missingNodeParam") } satisfies StorageActionState;
    }

    await deleteStorageNode(storageNodeId, session);

    await auditUserAction(
      session.userId,
      "storage.node.delete",
      { storageNodeId },
      undefined,
      session.currentTeamId,
    );

    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/storage");
    revalidatePath("/files");

    return { success: t("storagePage.action.deleteNodeSuccess") } satisfies StorageActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, t("storagePage.action.deleteNodeFailed")),
    } satisfies StorageActionState;
  }
}
