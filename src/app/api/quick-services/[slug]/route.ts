import { quickServiceCapability, quickServiceEndpointFingerprint, quickServiceRemoteTarget } from "@/lib/quick-service/target-identity";
import { t } from "@/lib/i18n/service-translations";
import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { enqueueQuickServiceJob } from "@/lib/quick-service/job-worker";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";
import { authorizeDockerServer } from "@/lib/docker/target";
import { withApiRoute } from "@/lib/auth/api-guard";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { TOKEN_QUICK_SERVICE_ACTIONS } from "@/lib/auth/bearer-route-policy";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { acknowledgeInstallReveal, readInstallReveal } from "@/lib/quick-service/install-reveal";
import { supportsCredentialReset } from "@/lib/quick-service/credential-reset";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { jsonResponse } from "@/lib/http/json-response";

const serviceActionSchema = z.discriminatedUnion("action", [z.object({
  // "reset_credentials" recreates the container with freshly generated sign-in secrets.
  action: z.enum([...TOKEN_QUICK_SERVICE_ACTIONS, "reset_credentials"]),
  serverId: z.string().min(1).optional().nullable(),
}), z.object({
  // "reveal" shows the initial sign-in details and may be repeated; "reveal_ack" is the operator's
  // "I have saved these": only that (or the 24-hour limit) deletes them.
  action: z.enum(["reveal", "reveal_ack"]), ref: z.string().uuid(), serverId: z.string().min(1).nullable().optional(),
})]);
const uninstallSchema = z.object({
  deleteVolumes: z.boolean().optional(),
  serverId: z.string().min(1).optional().nullable(),
}).optional();

export const dynamic = "force-dynamic";

export async function PATCH(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  return withApiRoute(request, { permission: "docker:manage", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: serviceActionSchema }, async ({ session, body }) => {
    const { slug } = await params;
    const { action } = body;
    const apiTokenId = verifiedBearerTokenId(session);
    if (apiTokenId && !TOKEN_QUICK_SERVICE_ACTIONS.some(allowed => allowed === action)) {
      throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
    }
    const serverId = body.serverId?.trim() || "";
    const instanceKey = serverId || HUB_HOST_INSTANCE_KEY;
    // On the hub host this acts on the platform's own containers, not a customer's.
    const server = await authorizeDockerServer(session, serverId || undefined, action === "reveal" || action === "reveal_ack" ? "manage" : quickServiceCapability[action]);
    const remote = server ? quickServiceRemoteTarget(server) : undefined;
    if (action === "reveal" || action === "reveal_ack") {
      const binding = { userId: session.userId, slug, serverId: serverId || null, teamId: remote?.expectedTeamId ?? null };
      const noStore = { headers: { "Cache-Control": "private, no-store" } };
      if (action === "reveal_ack") {
        await acknowledgeInstallReveal(body.ref, binding, session);
        await auditUserAction(session.userId, "quick_service.credentials.acknowledged", { slug, instanceKey, serverId: serverId || null }, undefined, binding.teamId);
        return jsonResponse({ acknowledged: true }, noStore);
      }
      const { notice, expiresAt } = await readInstallReveal(body.ref, binding, session);
      await auditUserAction(session.userId, "quick_service.credentials.viewed", { slug, instanceKey, serverId: serverId || null }, undefined, binding.teamId);
      return jsonResponse({ notice, expiresAt: expiresAt.toISOString() }, noStore);
    }
    if (action === "reset_credentials" && !supportsCredentialReset(slug)) {
      throw new ValidationError(t("backend.quickService.credentialResetUnsupported"));
    }
    const { job, taskId, reused } = await enqueueQuickServiceJob({
      title: t("backend.quick-service.job.action", { action, slug, instance: instanceKey }),
      teamId: remote?.expectedTeamId ?? null,
      createdBy: session.userId,
      payload: {
        ...(apiTokenId && { apiTokenId }),
        ...(remote && { endpointFingerprint: quickServiceEndpointFingerprint(remote.endpoint) }),
        action, slug, instanceKey, serverId: serverId || null,
      },
    });
    if (action === "reset_credentials" && !reused) {
      // The current sign-in details stop working: worth a warning in the audit trail.
      await auditUserAction(session.userId, "quick_service.credentials.reset", { slug, instanceKey, serverId: serverId || null }, "WARNING", remote?.expectedTeamId ?? null);
    }
    return jsonResponse({
      success: true,
      queued: true,
      reused,
      jobId: job.id,
      taskId,
      status: job.status,
      message: reused ? t("backend.quick-service.job.reused") : t("backend.quick-service.job.actionQueued"),
    }, { status: 202 });
  });
}

export async function DELETE(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  return withApiRoute(request, { permission: "docker:manage", rateLimit: GENERAL_WRITE_LIMIT, errorMessage: apiCopy("apiCopy.uninstall.failed.ecbcb52b"), bodySchema: uninstallSchema }, async ({ session, body }) => {
    const { slug } = await params;
    const deleteVolumes = body?.deleteVolumes === true;
    const apiTokenId = verifiedBearerTokenId(session);
    const serverId = body?.serverId?.trim() || "";
    const instanceKey = serverId || HUB_HOST_INSTANCE_KEY;
    // On the hub host this removes a platform container, and with deleteVolumes host paths under /opt or /srv.
    const server = await authorizeDockerServer(session, serverId || undefined, quickServiceCapability.uninstall);
    const remote = server ? quickServiceRemoteTarget(server) : undefined;
    if (remote && deleteVolumes) {
      return jsonResponse({
        error: apiCopy("apiCopy.remote.data.directory.deletion.is.not.supported.because.the.host.d20afa43"),
      }, { status: 400 });
    }
    const { job, taskId, reused } = await enqueueQuickServiceJob({
      title: t("backend.quick-service.job.uninstall", { slug, instance: instanceKey }),
      teamId: remote?.expectedTeamId ?? null,
      createdBy: session.userId,
      payload: {
        ...(apiTokenId && { apiTokenId }),
        ...(remote && { endpointFingerprint: quickServiceEndpointFingerprint(remote.endpoint) }),
        action: "uninstall", slug, deleteVolumes, instanceKey, serverId: serverId || null,
      },
    });
    await auditUserAction(session.userId, "quick_service.uninstall", { slug, instanceKey, serverId: serverId || null }, undefined, remote?.expectedTeamId ?? null);
    return jsonResponse({
      success: true,
      queued: true,
      reused,
      jobId: job.id,
      taskId,
      status: job.status,
      deleteVolumes,
      message: reused ? t("backend.quick-service.job.reused") : t("backend.quick-service.job.uninstallQueued"),
    }, { status: 202 });
  });
}
