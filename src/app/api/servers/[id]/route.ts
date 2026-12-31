import { revalidatePath } from "next/cache";
import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { apiError } from "@/lib/http/api-error";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { serverStatusSummary } from "@/lib/operations/server-inventory";
import { serverStatusRead } from "@/lib/operations/access";
import { getServerInventory } from "@/lib/server/inventory";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { findManagedProfile } from "@/lib/server/profile-management";
import { deleteServerProfile, describeServerStorageFates, getBlockingServerDeletionImpact, getServerDeletionImpact, updateServerProfile } from "@/lib/server/service";
import { describeServerDeletionBlockers } from "@/lib/server/service-deletion-impact";
import { profileFailure, refreshProfiles, serverIdFrom, type ServerContext } from "../mutation";
import { profileBilling, profileChanges, profileSchema } from "../profile-input";
import { jsonResponse } from "@/lib/http/json-response";

export async function GET(request: Request, context: ServerContext) {
  return withApiRoute(request, {
    ...serverStatusRead, rateLimit: GENERAL_READ_LIMIT,
  }, async ({ session }) => {
    const serverId = await serverIdFrom(context);
    const { servers } = await getServerInventory(session, { serverId });
    const server = servers[0];
    if (!server || server.id !== serverId) return apiError(404, apiCopy("apiCopy.server.not.found.d7783f94"), "NOT_FOUND");
    return jsonResponse({ server: await serverStatusSummary(session, server, commandRequestHref) });
  });
}

export async function PATCH(request: Request, context: ServerContext) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: profileSchema.or(z.strictObject({ operation: z.enum(["recheck", "switch-to-agent"]) })),
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const tr = await serverT();
    const serverId = await serverIdFrom(context);
    try {
      const billing = "operation" in body ? undefined : profileBilling(body);
      const changes = !("operation" in body) ? profileChanges(body, session)
        : body.operation === "recheck" ? { repairStoragePath: true }
        : { operatingSystem: "WINDOWS" as const, managementMode: "AGENT" as const };
      const updated = await updateServerProfile(serverId, billing ? { ...changes, billing } : changes, session);
      // Filed under the server's customer, so its auditors see who changed it, an administrator viewing all customers included.
      await auditUserAction(session.userId, "server.update", {
        serverId, name: updated.name, ...("operation" in body && { operation: body.operation }), changes: updated.profileChanges,
      }, undefined, updated.teamId ?? session.currentTeamId);
      refreshProfiles();
      const warnings = updated && "onboardingWarnings" in updated ? updated.onboardingWarnings ?? [] : [];
      return jsonResponse({
        ...(warnings.length ? { warning: true } : {}),
        success: updated?.operatingSystem === "WINDOWS"
          ? [tr("serversPage.windows.rdpSaved"), ...warnings].join(" ")
          : warnings.length > 0
          ? tr("serversPage.action.updateWithWarnings", { warnings: warnings.join(" ") })
          : tr("serversPage.action.updateSuccess"),
      });
    } catch (error) {
      return profileFailure(error, tr("serversPage.action.updateFailed"));
    }
  });
}

const deletion = z.object({ confirmDelete: z.boolean(), confirmName: z.string().trim().optional() });

export async function DELETE(request: Request, context: ServerContext) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: deletion,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const tr = await serverT();
    const serverId = await serverIdFrom(context);
    const current = await findManagedProfile(serverId, session);
    if (!current) return apiError(404, tr("serversPage.action.notFound"), "NOT_FOUND");

    const impact = await getServerDeletionImpact(serverId);
    const relatedStorageCount = impact.storageNodes;
    // The dialog names each node and what becomes of it.
    const relatedStorage = await describeServerStorageFates(serverId);
    const blockers = getBlockingServerDeletionImpact(impact);
    if (blockers.length > 0) {
      return apiError({
        status: 409, code: "CONFLICT", details: { relatedStorageCount, relatedStorage },
        message: tr("serversPage.action.deleteBlocked", { dependencies: describeServerDeletionBlockers(blockers, tr) }),
      });
    }
    if (!body.confirmDelete) return jsonResponse({ relatedStorageCount, relatedStorage });
    if (body.confirmName !== current.name) {
      return apiError({
        status: 400, code: "VALIDATION_FAILED", details: { relatedStorageCount, relatedStorage },
        message: tr("serversPage.action.deleteConfirmName", { name: current.name }),
      });
    }

    const result = await deleteServerProfile(serverId, session);
    // Filed under the server's customer, as a profile save is, whichever customer the administrator has selected.
    await auditUserAction(session.userId, "server.delete", { serverId, name: current.name }, undefined, current.teamId ?? session.currentTeamId);
    refreshProfiles(false);
    revalidatePath("/storage");
    return jsonResponse({
      success: tr(result.cleanupSkipped ? "serversPage.action.deleteSuccessCleanupPending" : "serversPage.action.deleteSuccess"),
    });
  });
}
