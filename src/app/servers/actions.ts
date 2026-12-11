"use server";

import { revalidatePath } from "next/cache";

import { requirePermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import { auditUserAction } from "@/lib/audit/service";
import {
  createServerProfile,
  createSshKey,
  deleteServerProfile,
  setServerDirectGatewayEnabled,
  toggleServerEnabled,
  updateServerProfile,
} from "@/lib/server/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { billingInputFromForm, normalizeServerBilling, updateServerBilling } from "@/lib/server/billing";
import { SshHostKeyApprovalRequiredError } from "@/lib/ssh/host-key";
import { getErrorMessage } from "@/lib/http/error-message";
import { SERVER_SYNC_TARGET_AUTH_VALUES, type ServerSyncTargetAuth } from "@/lib/sync/target-auth";
import { withServerActionLocale } from "@/lib/i18n/server-locale";
import { ForbiddenError } from "@/lib/errors";

export type ServerActionState = {
  error?: string;
  success?: string;
  relatedStorageCount?: number;
  hostKeySha256?: string;
  /** The saved pin the presented key replaces; absent on first contact. */
  previousHostKeySha256?: string;
  /** The tab was rendered for another customer than the session works in now. */
  scopeConflict?: boolean;
  /** Windows agent bootstrap one-liner, shown once after issuing a token. */
  installCommand?: string;
};

/** The sync login choice from the form; undefined when the form has no such field (Windows, older clients). */
function syncTargetAuthFromForm(formData: FormData): ServerSyncTargetAuth | undefined {
  const value = formData.get("syncTargetAuth");
  return typeof value === "string" && (SERVER_SYNC_TARGET_AUTH_VALUES as readonly string[]).includes(value)
    ? (value as ServerSyncTargetAuth)
    : undefined;
}

function parseTags(raw: string) {
  return raw
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function parseOptionalPolicyTags(formData: FormData, isAdmin: boolean): string[] | undefined {
  if (!isAdmin || !formData.has("policyTags")) return undefined;
  return parseTags(String(formData.get("policyTags") ?? "")).map((tag) => tag.toLowerCase());
}

/**
 * A create form names the customer its tab was rendered for. The active customer is one cookie per browser, so a
 * tab left open across a switch in another tab would otherwise create the resource under the new customer.
 * Forms that do not send the field (older clients) are not checked.
 */
function customerScopeConflict(formData: FormData, session: { currentTeamId: string | null }): boolean {
  if (!formData.has("expectedTeamId")) return false;
  return String(formData.get("expectedTeamId") ?? "") !== (session.currentTeamId ?? "");
}

/**
 * The session a create action writes as. A platform administrator in the all-customers view has no active
 * customer, and every create refused — after the whole form was filled in. Their form names the customer itself
 * (`targetTeamId`, a live customer): the resource is created for it exactly as if that customer were selected.
 * Anyone else, or anyone with an active customer, writes as the session; the field is then ignored.
 * (Not exported: every export of a "use server" module is an action a browser can call.)
 */
async function resolveCreateTargetSession<S extends TeamSession>(
  formData: FormData,
  session: S,
): Promise<{ session: S } | { error: "customerRequired" | "customerNotFound" }> {
  if (session.currentTeamId || !isGlobalTeamManager(session)) return { session };
  const chosen = String(formData.get("targetTeamId") ?? "").trim();
  if (!chosen) return { error: "customerRequired" };
  const { prisma } = await import("@/lib/db");
  const customer = chosen.length <= 64
    ? await prisma.team.findFirst({ where: { id: chosen, deletedAt: null }, select: { id: true } })
    : null;
  if (!customer) return { error: "customerNotFound" };
  return { session: { ...session, currentTeamId: customer.id } };
}

/** Both fingerprints of a pending host-key approval, for the old/new comparison. */
function hostKeyApprovalState(error: unknown): Pick<ServerActionState, "hostKeySha256" | "previousHostKeySha256"> {
  if (!(error instanceof SshHostKeyApprovalRequiredError)) return {};
  return {
    hostKeySha256: error.hostKeySha256,
    ...(error.previousHostKeySha256 ? { previousHostKeySha256: error.previousHostKeySha256 } : {}),
  };
}

async function serverActionTranslator() {
  const locale = await getServerLocale();
  return (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
}

function runServerForm(action: () => Promise<ServerActionState>): Promise<ServerActionState> {
  return withServerActionLocale(async () => {
    try { return await action(); } catch (error) {
      if (error instanceof ForbiddenError) return { error: error.message };
      throw error;
    }
  });
}

export async function createServerAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => createServerActionImpl(_prevState, formData));
}

async function createServerActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const actor = await requirePermission("server:write");
  const tr = await serverActionTranslator();
  if (customerScopeConflict(formData, actor)) {
    return { error: tr("serversPage.action.customerScopeChanged"), scopeConflict: true } as ServerActionState;
  }
  const target = await resolveCreateTargetSession(formData, actor);
  if ("error" in target) {
    return { error: tr(target.error === "customerRequired" ? "serversPage.action.createCustomerRequired" : "serversPage.action.createCustomerNotFound") } as ServerActionState;
  }
  // The customer the server is created for: the active one, or the one an all-customers administrator chose.
  const session = target.session;

  try {
    const name = String(formData.get("name") ?? "");
    const host = String(formData.get("host") ?? "");
    const port = Number(String(formData.get("port") ?? "22"));
    const username = String(formData.get("username") ?? "") || undefined;
    const connectionType = String(
      formData.get("connectionType") ?? "SSH_KEY",
    ) as "SSH_KEY" | "PASSWORD";
    const managementMode: "DIRECT" | "AGENT" = formData.get("managementMode") === "AGENT" ? "AGENT" : "DIRECT";
    const sshKeyId = String(formData.get("sshKeyId") ?? "") || undefined;
    const password = String(formData.get("password") ?? "") || undefined;
    const description = String(formData.get("description") ?? "");
    const tags = parseTags(String(formData.get("tags") ?? ""));
    const policyTags = parseOptionalPolicyTags(formData, isGlobalTeamManager(session));
    const enableDirectGateway = formData.get("enableDirectGateway") === "on";
    const directGatewayProtocol =
      formData.get("directGatewayProtocol") === "https" ? "https" : "http";
    const directGatewayDomain = String(formData.get("directGatewayDomain") ?? "").trim();
    // Blank → the login user's own folder, chosen server-side.
    const storagePath = String(formData.get("storagePath") ?? "").trim() || undefined;
    const costAutoSync = formData.get("costAutoSync") === "on";
    const syncTargetAuth = syncTargetAuthFromForm(formData);
    const costMonthlyAmount = String(formData.get("costMonthlyAmount") ?? "");
    const costCurrency = String(formData.get("costCurrency") ?? "CNY") as "CNY" | "USD" | "EUR" | "JPY" | "HKD";
    const costProvider = String(formData.get("costProvider") ?? "");
    const approvedHostKeySha256 = String(formData.get("approvedHostKeySha256") ?? "") || undefined;
    const saveAsDraftOnConnectionFailure =
      formData.get("saveAsDraftOnConnectionFailure") === "on";
    // Checked before anything is created, stored once the profile exists.
    const billingInput = billingInputFromForm(formData);
    const billing = billingInput ? normalizeServerBilling(billingInput) : null;

    const windows = formData.get("operatingSystem") === "WINDOWS";
    const created = await createServerProfile(windows ? {
      operatingSystem: "WINDOWS", name, host,
      port: Number(formData.get("port") ?? 3389), username: username ?? "", description, tags,
      ...(policyTags !== undefined ? { policyTags } : {}),
      managementMode,
      rdpPassword: String(formData.get("rdpPassword") ?? ""),
      rdpDomain: String(formData.get("rdpDomain") ?? ""),
      rdpIgnoreCertificate: formData.get("rdpIgnoreCertificate") === "on",
      rdpCertificateSha256: String(formData.get("rdpCertificateSha256") ?? ""),
      windowsSftpEnabled: formData.get("windowsSftpEnabled") === "on",
      windowsSftpPort: Number(formData.get("windowsSftpPort") ?? 22),
      windowsSftpUsername: String(formData.get("windowsSftpUsername") ?? ""),
      windowsSftpPassword: String(formData.get("windowsSftpPassword") ?? ""),
      windowsSftpPath: String(formData.get("windowsSftpPath") ?? ""),
      approvedHostKeySha256,
      costAutoSync, costMonthlyAmount, costCurrency, costProvider,
    } : {
      name,
      host,
      port,
      username,
      connectionType,
      managementMode,
      sshKeyId,
      password,
      description,
      tags,
      ...(policyTags !== undefined ? { policyTags } : {}),
      enableDirectGateway,
      directGatewayProtocol,
      directGatewayDomain: directGatewayDomain || undefined,
      storagePath,
      ...(syncTargetAuth ? { syncTargetAuth } : {}),
      costAutoSync,
      costMonthlyAmount,
      costCurrency,
      costProvider,
      approvedHostKeySha256,
      saveAsDraftOnConnectionFailure,
    }, session);
    if (billing) await updateServerBilling(created.id, created.teamId, billing, session);

    await auditUserAction(
      session.userId,
      "server.create",
      { serverId: created.id, name, host },
      undefined,
      session.currentTeamId,
    );

    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/storage");
    revalidatePath("/files");

    return {
      success:
        created.enabled === false
          ? tr("serversPage.action.createDraftSaved", {
              details: created.draftReason || tr("serversPage.action.connectionNotReady"),
            })
          : created.onboardingWarnings.length > 0
          ? tr("serversPage.action.createWithWarnings", { warnings: created.onboardingWarnings.join(" ") })
          : tr("serversPage.action.createSuccess"),
    } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.action.createFailed")),
      ...hostKeyApprovalState(error),
    } as ServerActionState;
  }
}

export async function updateServerAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => updateServerActionImpl(_prevState, formData));
}

async function updateServerActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("server:write");
  const tr = await serverActionTranslator();

  try {
    const serverId = String(formData.get("serverId") ?? "");
    const connectionType = String(
      formData.get("connectionType") ?? "PASSWORD",
    ) as "SSH_KEY" | "PASSWORD";
    const managementMode: "DIRECT" | "AGENT" = formData.get("managementMode") === "AGENT" ? "AGENT" : "DIRECT";
    const password = String(formData.get("password") ?? "");
    const sshKeyId = String(formData.get("sshKeyId") ?? "");
    const approvedHostKeySha256 = String(formData.get("approvedHostKeySha256") ?? "") || undefined;

    const storagePathRaw = String(formData.get("storagePath") ?? "").trim();
    const repairStoragePath = formData.get("repairStoragePath") === "on";
    const updatedSyncTargetAuth = syncTargetAuthFromForm(formData);
    const billingInput = billingInputFromForm(formData);
    const billing = billingInput ? normalizeServerBilling(billingInput) : null;
    const policyTags = parseOptionalPolicyTags(formData, isGlobalTeamManager(session));
    const changes = formData.get("operatingSystem") === "WINDOWS" ? {
      operatingSystem: "WINDOWS" as const,
      name: String(formData.get("name") ?? ""), host: String(formData.get("host") ?? ""),
      port: Number(formData.get("port") ?? 3389), username: String(formData.get("username") ?? ""),
      description: String(formData.get("description") ?? ""), tags: parseTags(String(formData.get("tags") ?? "")),
      ...(policyTags !== undefined ? { policyTags } : {}),
      managementMode,
      rdpPassword: String(formData.get("rdpPassword") ?? "") || undefined,
      rdpDomain: String(formData.get("rdpDomain") ?? ""),
      rdpIgnoreCertificate: formData.get("rdpIgnoreCertificate") === "on",
      rdpCertificateSha256: String(formData.get("rdpCertificateSha256") ?? ""),
      windowsSftpEnabled: formData.get("windowsSftpEnabled") === "on",
      windowsSftpPort: Number(formData.get("windowsSftpPort") ?? 22),
      windowsSftpUsername: String(formData.get("windowsSftpUsername") ?? ""),
      windowsSftpPassword: String(formData.get("windowsSftpPassword") ?? "") || undefined,
      windowsSftpPath: String(formData.get("windowsSftpPath") ?? ""),
      approvedHostKeySha256,
      costAutoSync: formData.get("costAutoSync") === "on",
      costMonthlyAmount: String(formData.get("costMonthlyAmount") ?? ""),
      costCurrency: String(formData.get("costCurrency") ?? "CNY") as "CNY" | "USD" | "EUR" | "JPY" | "HKD",
      costProvider: String(formData.get("costProvider") ?? ""),
    } : {
      name: String(formData.get("name") ?? ""),
      host: String(formData.get("host") ?? ""),
      port: Number(String(formData.get("port") ?? "22")),
      username: String(formData.get("username") ?? "") || undefined,
      connectionType,
      managementMode,
      sshKeyId:
        connectionType === "SSH_KEY" ? sshKeyId || undefined : undefined,
      password:
        connectionType === "PASSWORD" && password ? password : undefined,
      description: String(formData.get("description") ?? ""),
      tags: parseTags(String(formData.get("tags") ?? "")),
      ...(policyTags !== undefined ? { policyTags } : {}),
      costAutoSync: formData.get("costAutoSync") === "on",
      costMonthlyAmount: String(formData.get("costMonthlyAmount") ?? ""),
      costCurrency: String(formData.get("costCurrency") ?? "CNY") as "CNY" | "USD" | "EUR" | "JPY" | "HKD",
      costProvider: String(formData.get("costProvider") ?? ""),
      approvedHostKeySha256,
      ...(storagePathRaw ? { storagePath: storagePathRaw } : {}),
      ...(updatedSyncTargetAuth ? { syncTargetAuth: updatedSyncTargetAuth } : {}),
      repairStoragePath,
      removeSshCredential: formData.get("removeSshCredential") === "on",
    };

    const updated = await updateServerProfile(serverId, changes, session);
    if (billing) await updateServerBilling(serverId, updated.teamId, billing, session);

    await auditUserAction(
      session.userId,
      "server.update",
      { serverId, fields: [...Object.keys(changes), ...(billing ? ["expiresAt", "trafficQuotaBytes", "trafficQuotaMode"] : [])] },
      undefined,
      session.currentTeamId,
    );

    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/storage");
    revalidatePath("/files");

    const warnings =
      updated && typeof updated === "object" && "onboardingWarnings" in updated
        ? (updated as { onboardingWarnings?: string[] }).onboardingWarnings ?? []
        : [];
    return {
      success:
        warnings.length > 0
          ? tr("serversPage.action.updateWithWarnings", { warnings: warnings.join(" ") })
          : tr("serversPage.action.updateSuccess"),
    } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.action.updateFailed")),
      ...hostKeyApprovalState(error),
    } as ServerActionState;
  }
}

export async function createSshKeyAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => createSshKeyActionImpl(_prevState, formData));
}

async function createSshKeyActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const actor = await requirePermission("server:write");
  const tr = await serverActionTranslator();
  if (customerScopeConflict(formData, actor)) {
    return { error: tr("serversPage.action.customerScopeChanged"), scopeConflict: true } as ServerActionState;
  }
  const target = await resolveCreateTargetSession(formData, actor);
  if ("error" in target) {
    return { error: tr(target.error === "customerRequired" ? "serversPage.action.createCustomerRequired" : "serversPage.action.createCustomerNotFound") } as ServerActionState;
  }
  const session = target.session;

  try {
    const uploadedFile = formData.get("keyFile");
    const keyFile = uploadedFile instanceof File && uploadedFile.size > 0
      ? Buffer.from(await uploadedFile.arrayBuffer()) : null;

    await createSshKey({
      name: String(formData.get("name") ?? ""),
      publicKey: String(formData.get("publicKey") ?? ""),
      privateKey: String(formData.get("privateKey") ?? "") || null,
      keyFile,
      passphrase: String(formData.get("passphrase") ?? "") || null,
      createdById: session.userId,
      session,
    });

    await auditUserAction(
      session.userId,
      "ssh_key.create",
      { name: String(formData.get("name") ?? "") },
      undefined,
      session.currentTeamId,
    );

    revalidatePath("/");
    revalidatePath("/servers");

    return {
      success: tr("serversPage.action.sshKeyCreated"),
    } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.action.sshKeyCreateFailed")),
    } as ServerActionState;
  }
}

export async function toggleServerAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => toggleServerActionImpl(_prevState, formData));
}

async function toggleServerActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("server:write");
  const tr = await serverActionTranslator();

  try {
    const serverId = String(formData.get("serverId") ?? "");
    const approvedHostKeySha256 = String(formData.get("approvedHostKeySha256") ?? "") || undefined;
    const updated = await toggleServerEnabled(serverId, session, approvedHostKeySha256);
    const newState = updated.enabled;
    await auditUserAction(
      session.userId,
      "server.toggle",
      { serverId, enabled: newState },
      undefined,
      session.currentTeamId,
    );
    revalidatePath("/");
    revalidatePath("/servers");
    const onboardingWarnings =
      "onboardingWarnings" in updated && Array.isArray(updated.onboardingWarnings)
        ? updated.onboardingWarnings
        : [];
    return {
      success: onboardingWarnings.length > 0
        ? tr("serversPage.action.toggleWithWarnings", {
            warnings: onboardingWarnings.join(" "),
          })
        : tr("serversPage.action.toggleSuccess"),
    } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.action.toggleFailed")),
      ...hostKeyApprovalState(error),
    } as ServerActionState;
  }
}

/**
 * Re-verify a server's SSH host fingerprint (reinstalled VPS).
 *
 * The first submit only probes: it answers with the saved and the presented fingerprint. The pin is replaced on
 * a second submit that carries the presented fingerprint together with the ticked confirmation.
 */
export async function reverifyServerHostKeyAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => reverifyServerHostKeyActionImpl(_prevState, formData));
}

async function reverifyServerHostKeyActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("server:write");
  const tr = await serverActionTranslator();

  try {
    const serverId = String(formData.get("serverId") ?? "");
    // Without the ticked confirmation the submitted fingerprint is ignored: nothing is trusted by default.
    const approvedHostKeySha256 = formData.get("confirmHostKey") === "on"
      ? String(formData.get("approvedHostKeySha256") ?? "") || undefined
      : undefined;
    const { reverifyServerHostKey } = await import("@/lib/server/host-key-reverify");
    const result = await reverifyServerHostKey(serverId, session, approvedHostKeySha256);
    if (!result.changed) {
      return { success: tr("serversPage.hostKey.unchanged", { fingerprint: result.hostKeySha256 }) } as ServerActionState;
    }
    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/storage");
    revalidatePath("/files");
    return {
      success: tr("serversPage.hostKey.retrusted", { count: result.storageNodesUpdated }),
    } as ServerActionState;
  } catch (error) {
    const approval = hostKeyApprovalState(error);
    return {
      // The comparison prompt replaces the message while an approval is pending.
      ...(approval.hostKeySha256 ? {} : { error: getErrorMessage(error, tr("serversPage.hostKey.failed")) }),
      ...approval,
    } as ServerActionState;
  }
}

export async function toggleDirectGatewayAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => toggleDirectGatewayActionImpl(_prevState, formData));
}

async function toggleDirectGatewayActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("server:write");
  const tr = await serverActionTranslator();

  try {
    const serverId = String(formData.get("serverId") ?? "");
    const enabled = formData.get("enabledDirectGateway") === "true";
    const directGatewayProtocol =
      formData.get("directGatewayProtocol") === "https" ? "https" : "http";
    const directGatewayDomain = String(formData.get("directGatewayDomain") ?? "").trim();
    // The domain is used only by HTTPS (the reverse proxy's certificate); HTTP ignores it, so it is not recorded either.
    const publicDomain = enabled && directGatewayProtocol === "https" ? directGatewayDomain || null : null;
    await setServerDirectGatewayEnabled(serverId, enabled, {
      publicProtocol: directGatewayProtocol,
      // Always public-listen for HTTP; HTTPS uses loopback + auto reverse-proxy.
      publicListen: enabled ? true : undefined,
      publicDomain,
    }, session);
    await auditUserAction(
      session.userId,
      "server.direct_gateway.toggle",
      {
        serverId,
        enabled,
        protocol: directGatewayProtocol,
        publicDomain,
      },
      undefined,
      session.currentTeamId,
    );
    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/storage");
    revalidatePath("/files");
    return {
      success: enabled
        ? tr("serversPage.action.directGatewayEnabled")
        : tr("serversPage.action.directGatewayDisabled"),
    } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.action.directGatewayFailed")),
    } as ServerActionState;
  }
}

/** Servers one batch disable may name. */
const BATCH_TOGGLE_MAX = 200;

export async function batchToggleServerAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => batchToggleServerActionImpl(_prevState, formData));
}

async function batchToggleServerActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("server:write");
  const tr = await serverActionTranslator();

  try {
    const enabled = formData.get("enabled") === "true";
    const serverIds = Array.from(new Set(formData.getAll("serverIds").map(String).filter(Boolean)));

    if (serverIds.length === 0) {
      return { error: tr("serversPage.action.batchEmpty") } as ServerActionState;
    }
    if (serverIds.length > BATCH_TOGGLE_MAX) {
      // Said as what it is: "select at least one node" answered a selection of 201.
      return { error: tr("serversPage.action.batchTooMany", { count: serverIds.length, max: BATCH_TOGGLE_MAX }) } as ServerActionState;
    }
    if (enabled) {
      return { error: tr("serversPage.action.batchEnableIndividual") } as ServerActionState;
    }

    const { prisma } = await import("@/lib/db");
    const { serverProfileTeamWhere } = await import("@/lib/auth/team-scope");
    const { withServerLifecycleLock } = await import("@/lib/server/lifecycle-lock");
    const scopeWhere = serverProfileTeamWhere(session);
    // Strict scope: only lock and disable servers belonging to the caller's scope,
    // never quarantined null-team servers or other tenants' nodes.
    const scopedRows = await prisma.server.findMany({
      where: { id: { in: serverIds }, ...scopeWhere },
      select: { id: true },
    });
    const updatedIds: string[] = [];
    try {
      for (const row of scopedRows) {
        await withServerLifecycleLock(row.id, async () => {
          const updated = await prisma.server.updateMany({
            where: { id: row.id, ...scopeWhere },
            data: { enabled },
          });
          if (updated.count > 0) updatedIds.push(row.id);
        });
      }
    } finally {
      // Always record an audit entry and refresh UI if any server was disabled,
      // even when a later row fails to acquire its lifecycle lock.
      if (updatedIds.length > 0) {
        await auditUserAction(
          session.userId,
          "server.batch_toggle",
          {
            enabled,
            requestedCount: serverIds.length,
            updatedCount: updatedIds.length,
            serverIds: updatedIds,
          },
          undefined,
          session.currentTeamId,
        );
        revalidatePath("/");
        revalidatePath("/servers");
      }
    }
    if (updatedIds.length === 0) {
      await auditUserAction(
        session.userId,
        "server.batch_toggle",
        {
          enabled,
          requestedCount: serverIds.length,
          updatedCount: 0,
          serverIds: [],
        },
        undefined,
        session.currentTeamId,
      );
      revalidatePath("/");
      revalidatePath("/servers");
    }

    return {
      success: tr("serversPage.action.batchDisabled", { count: updatedIds.length }),
    } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.action.batchFailed")),
    } as ServerActionState;
  }
}

export async function deleteServerAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => deleteServerActionImpl(_prevState, formData));
}

async function deleteServerActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("server:write");
  const tr = await serverActionTranslator();

  try {
    const serverId = String(formData.get("serverId") ?? "");
    const confirmDelete = formData.get("confirmDelete") === "true";

    const { prisma } = await import("@/lib/db");
    const { serverProfileTeamWhere } = await import("@/lib/auth/team-scope");
    // Same scope as deleteServerProfile below, so the confirm prompt cannot
    // disclose the name of a server the delete would then refuse.
    const current = await prisma.server.findFirst({
      where: { id: serverId, ...serverProfileTeamWhere(session) },
      select: { name: true },
    });
    if (!current) {
      return { error: tr("serversPage.action.notFound") } as ServerActionState;
    }

    const { getBlockingServerDeletionImpact, getServerDeletionImpact } =
      await import("@/lib/server/service");
    const deletionImpact = await getServerDeletionImpact(serverId);
    const relatedStorageCount = deletionImpact.storageNodes;
    const blockers = getBlockingServerDeletionImpact(deletionImpact);

    if (blockers.length > 0) {
      const { describeServerDeletionBlockers } = await import("@/lib/server/service-deletion-impact");
      return {
        relatedStorageCount,
        error: tr("serversPage.action.deleteBlocked", { dependencies: describeServerDeletionBlockers(blockers, tr) }),
      } as ServerActionState;
    }

    if (!confirmDelete) {
      return {
        relatedStorageCount,
      } as ServerActionState;
    }

    const confirmName = String(formData.get("confirmName") ?? "").trim();
    if (confirmName !== current.name) {
      return {
        relatedStorageCount,
        error: tr("serversPage.action.deleteConfirmName", { name: current.name }),
      } as ServerActionState;
    }

    const serverName = current.name;
    const deletion = await deleteServerProfile(serverId, session);
    await auditUserAction(
      session.userId,
      "server.delete",
      { serverId, name: serverName },
      undefined,
      session.currentTeamId,
    );
    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/storage");
    return {
      success: deletion.cleanupSkipped
        ? tr("serversPage.action.deleteSuccessCleanupPending")
        : tr("serversPage.action.deleteSuccess"),
    } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.action.deleteFailed")),
    } as ServerActionState;
  }
}

/**
 * Repair or upgrade a Linux Agent: installs the current build over SSH and
 * restarts it (a running Agent would keep its revoked token otherwise).
 */
export async function reinstallServerAgentAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => reinstallServerAgentActionImpl(_prevState, formData));
}

async function reinstallServerAgentActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("server:write");
  const tr = await serverActionTranslator();

  try {
    const serverId = String(formData.get("serverId") ?? "");
    const { prisma } = await import("@/lib/db");
    const { serverProfileTeamWhere } = await import("@/lib/auth/team-scope");
    const current = await prisma.server.findFirst({
      where: { id: serverId, ...serverProfileTeamWhere(session) },
      select: { teamId: true, operatingSystem: true, managementMode: true, host: true },
    });
    if (!current) {
      return { error: tr("serversPage.action.notFound") } as ServerActionState;
    }
    const { isLocalHostLiteral } = await import("@/lib/server/service-internals");
    if (current.operatingSystem === "WINDOWS" || current.managementMode !== "AGENT" || isLocalHostLiteral(current.host)) {
      return { error: tr("serversPage.agent.reinstallUnavailable") } as ServerActionState;
    }

    const { installServerAgent } = await import("@/lib/server/agent-service");
    await installServerAgent(serverId, current.teamId, serverProfileTeamWhere(session));
    await auditUserAction(
      session.userId,
      "server.agent_reinstall",
      { serverId },
      undefined,
      session.currentTeamId,
    );
    revalidatePath("/servers");
    return { success: tr("serversPage.agent.reinstalled") } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.agent.reinstallFailed")),
    } as ServerActionState;
  }
}

export async function getWindowsAgentInstallCommandAction(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  return runServerForm(() => getWindowsAgentInstallCommandActionImpl(_prevState, formData));
}

async function getWindowsAgentInstallCommandActionImpl(
  _prevState: ServerActionState | null,
  formData: FormData,
) {
  const session = await requirePermission("server:write");
  const tr = await serverActionTranslator();

  try {
    const serverId = String(formData.get("serverId") ?? "");
    const { prisma } = await import("@/lib/db");
    const { serverProfileTeamWhere } = await import("@/lib/auth/team-scope");
    // Scope the existence check the same way as edits, so the command cannot
    // be requested for a node outside the caller's team.
    const current = await prisma.server.findFirst({
      where: { id: serverId, ...serverProfileTeamWhere(session) },
      select: { teamId: true },
    });
    if (!current) {
      return { error: tr("serversPage.action.notFound") } as ServerActionState;
    }

    const { prepareWindowsAgentInstall } = await import("@/lib/server/agent-service");
    const { installCommand } = await prepareWindowsAgentInstall(serverId, current.teamId, serverProfileTeamWhere(session));

    await auditUserAction(
      session.userId,
      "server.agent_install_command",
      { serverId },
      undefined,
      session.currentTeamId,
    );

    // The token is embedded in the one-liner; issuing a new one revokes the
    // previous token, so this command is the only valid install command.
    return { success: tr("serversPage.action.agentCommandIssued"), installCommand } as ServerActionState;
  } catch (error) {
    return {
      error: getErrorMessage(error, tr("serversPage.action.agentCommandFailed")),
    } as ServerActionState;
  }
}

export async function getServerFormOptions() {
  return withServerActionLocale(() => getServerFormOptionsImpl());
}

async function getServerFormOptionsImpl() {
  const session = await requirePermission("server:write");
  const sshKeys = await import("@/lib/server/service").then((mod) =>
    mod.listSshKeys(session),
  );
  return { sshKeys };
}
