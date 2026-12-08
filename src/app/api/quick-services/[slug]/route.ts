import { quickServiceCapability, quickServiceEndpointFingerprint, quickServiceRemoteTarget } from "@/lib/quick-service/target-identity";
import { t } from "@/lib/i18n/service-translations";
import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auditUserAction } from "@/lib/audit/service";
import { enqueueQuickServiceJob } from "@/lib/quick-service/job-worker";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/quick-service/docker-cli";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { assertHubHostDockerAccess } from "@/lib/docker/hub-host-access";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { acknowledgeInstallReveal, readInstallReveal } from "@/lib/quick-service/install-reveal";
import { supportsCredentialReset } from "@/lib/quick-service/credential-reset";
import { ValidationError } from "@/lib/errors";

const serviceActionSchema = z.discriminatedUnion("action", [z.object({
	// "reset_credentials" recreates the container with freshly generated sign-in secrets.
	action: z.enum(["start", "stop", "sync", "update", "reset_credentials"]),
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
		const serverId = body.serverId?.trim() || "";
		const instanceKey = serverId || HUB_HOST_INSTANCE_KEY;
		let remote: ReturnType<typeof quickServiceRemoteTarget> | undefined;
		if (serverId) {
			const access = await assertServerTeamAccess(session, serverId, action === "reveal" || action === "reveal_ack" ? "manage" : quickServiceCapability[action]);
			if (!access.ok) return access.response;
			remote = quickServiceRemoteTarget(access.server);
		} else {
			// start/stop/update against the hub host acts on the platform's own
			// containers, not this tenant's.
			const hubAccess = assertHubHostDockerAccess(session);
			if (!hubAccess.ok) return hubAccess.response;
		}
		if (action === "reveal" || action === "reveal_ack") {
			const binding = { userId: session.userId, slug, serverId: serverId || null, teamId: remote?.expectedTeamId ?? null };
			const noStore = { headers: { "Cache-Control": "private, no-store" } };
			if (action === "reveal_ack") {
				await acknowledgeInstallReveal(body.ref, binding, session);
				await auditUserAction(session.userId, "quick_service.credentials.acknowledged", { slug, instanceKey, serverId: serverId || null }, undefined, binding.teamId);
				return NextResponse.json({ acknowledged: true }, noStore);
			}
			const { notice, expiresAt } = await readInstallReveal(body.ref, binding, session);
			await auditUserAction(session.userId, "quick_service.credentials.viewed", { slug, instanceKey, serverId: serverId || null }, undefined, binding.teamId);
			return NextResponse.json({ notice, expiresAt: expiresAt.toISOString() }, noStore);
		}
		if (action === "reset_credentials" && !supportsCredentialReset(slug)) {
			throw new ValidationError(t("backend.quickService.credentialResetUnsupported"));
		}
		const { job, taskId, reused } = await enqueueQuickServiceJob({
			title: t("backend.quick-service.job.action", { action, slug, instance: instanceKey }),
			teamId: remote?.expectedTeamId ?? null,
			createdBy: session.userId,
			payload: { ...(remote && { endpointFingerprint: quickServiceEndpointFingerprint(remote.endpoint) }), action, slug, instanceKey, serverId: serverId || null },
		});
		if (action === "reset_credentials" && !reused) {
			// The current sign-in details stop working: worth a warning in the audit trail.
			await auditUserAction(session.userId, "quick_service.credentials.reset", { slug, instanceKey, serverId: serverId || null }, "WARNING", remote?.expectedTeamId ?? null);
		}
		return NextResponse.json({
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
		const serverId = body?.serverId?.trim() || "";
		const instanceKey = serverId || HUB_HOST_INSTANCE_KEY;
		let remote: ReturnType<typeof quickServiceRemoteTarget> | undefined;
		if (!serverId) {
			// Uninstalling on the hub host removes a platform container, and with
			// deleteVolumes it rm -rf's host paths under /opt or /srv.
			const hubAccess = assertHubHostDockerAccess(session);
			if (!hubAccess.ok) return hubAccess.response;
		}
		if (serverId) {
			const access = await assertServerTeamAccess(session, serverId, quickServiceCapability.uninstall);
			if (!access.ok) return access.response;
			remote = quickServiceRemoteTarget(access.server);
			if (deleteVolumes) {
				return NextResponse.json({
					error: apiCopy("apiCopy.remote.data.directory.deletion.is.not.supported.because.the.host.d20afa43"),
				}, { status: 400 });
			}
		}
		const { job, taskId, reused } = await enqueueQuickServiceJob({
			title: t("backend.quick-service.job.uninstall", { slug, instance: instanceKey }),
			teamId: remote?.expectedTeamId ?? null,
			createdBy: session.userId,
			payload: { ...(remote && { endpointFingerprint: quickServiceEndpointFingerprint(remote.endpoint) }), action: "uninstall", slug, deleteVolumes, instanceKey, serverId: serverId || null },
		});
		await auditUserAction(session.userId, "quick_service.uninstall", { slug, instanceKey, serverId: serverId || null }, undefined, remote?.expectedTeamId ?? null);
		return NextResponse.json({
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
