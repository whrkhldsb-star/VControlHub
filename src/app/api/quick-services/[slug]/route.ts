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
import { consumeInstallReveal } from "@/lib/quick-service/install-reveal";

const serviceActionSchema = z.discriminatedUnion("action", [z.object({
	action: z.enum(["start", "stop", "sync", "update"]),
	serverId: z.string().min(1).optional().nullable(),
}), z.object({ action: z.literal("reveal"), ref: z.string().uuid(), serverId: z.string().min(1).nullable().optional() })]);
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
			const access = await assertServerTeamAccess(session, serverId, action === "reveal" ? "manage" : quickServiceCapability[action]);
			if (!access.ok) return access.response;
			remote = quickServiceRemoteTarget(access.server);
		} else {
			// start/stop/update against the hub host acts on the platform's own
			// containers, not this tenant's.
			const hubAccess = assertHubHostDockerAccess(session);
			if (!hubAccess.ok) return hubAccess.response;
		}
		if (action === "reveal") {
			const notice = await consumeInstallReveal(body.ref, { userId: session.userId, slug, serverId: serverId || null, teamId: remote?.expectedTeamId ?? null }, session);
			return NextResponse.json({ notice }, { headers: { "Cache-Control": "private, no-store" } });
		}
		const { job, taskId, reused } = await enqueueQuickServiceJob({
			title: t("backend.quick-service.job.action", { action, slug, instance: instanceKey }),
			teamId: remote?.expectedTeamId ?? null,
			createdBy: session.userId,
			payload: { ...(remote && { endpointFingerprint: quickServiceEndpointFingerprint(remote.endpoint) }), action, slug, instanceKey, serverId: serverId || null },
		});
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
