import { collectOptionPages } from "@/lib/server/option-pages";
import { quickServiceCapability, quickServiceEndpointFingerprint, quickServiceRemoteTarget } from "@/lib/quick-service/target-identity";
import { cachedProbe, dockerStatusCache, usedPortsCache } from "@/lib/quick-service/route-probe-cache";
import { ReviewChangedError, templateRevision } from "@/lib/quick-service/template-revision";
import { t } from "@/lib/i18n/service-translations";
import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { z } from "zod";

const installSchema = z.object({
	slug: z.string().min(1),
	revision: z.string().max(128).optional(),
	customPort: z.number().int().min(1).max(65535).optional(),
	/** empty/undefined = hub-host; otherwise Server.id */
	serverId: z.string().min(1).optional().nullable(),
});

import { auditUserAction } from "@/lib/audit/service";
import { SERVICE_CATALOG } from "@/lib/quick-service/catalog";
import { config } from "@/lib/config/env";
import { prepareInstallSecrets } from "@/lib/quick-service/install-notice";
import { enqueueQuickServiceJob } from "@/lib/quick-service/job-worker";
import {
	listQuickServices,
	checkPort,
	getUsedPorts,
} from "@/lib/quick-service/service";
import { AppError, ConflictError, ValidationError } from "@/lib/errors";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { getRemoteApps, normalizedAppToTemplate } from "@/lib/quick-service/app-source-sync";
import { HUB_HOST_INSTANCE_KEY, getDockerEnvironmentStatusFor, getRemoteUsedPorts } from "@/lib/quick-service/docker-cli";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { assertHubHostDockerAccess } from "@/lib/docker/hub-host-access";
import { getErrorMessage } from "@/lib/http/error-message";

export const dynamic = "force-dynamic";

/**
 * Install targets for the picker. Multi-tenant: never return other teams'
 * server id/name/host. Admins (team:manage) still see everything via
 * serverTeamWhere(); unassigned legacy hosts are manager-only.
 */
function listInstallTargets(session: Parameters<typeof serverTeamWhere>[0]) {
	return collectOptionPages(page => prisma.server.findMany({
		where: { enabled: true, operatingSystem: "LINUX", ...serverTeamWhere(session, "manage") },
		orderBy: [{ name: "asc" }, { id: "asc" }],
		...page,
		select: { id: true, name: true, host: true },
	}));
}

/**
 * How many variables a stored environment holds. The column is JSON text:
 * counted with Object.keys it gave the length of that text ("{}" was 2).
 */
function countEnvKeys(envJson: unknown): number {
	try {
		const parsed: unknown = typeof envJson === "string" ? JSON.parse(envJson) : envJson;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed).length : 0;
	} catch {
		return 0;
	}
}

/** GET /api/quick-services — list catalog + installed + remote services */
const USED_PORTS_TTL_MS = 15_000;
const DOCKER_STATUS_TTL_MS = 45_000;

export async function GET(request: Request) {
	return withApiRoute(request, { permission: "docker:manage", rateLimit: GENERAL_READ_LIMIT, errorStatus: 500, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8") }, async ({ session }) => {
		const url = new URL(request.url);
		const serverId = url.searchParams.get("serverId")?.trim() || "";
		const instanceKey = serverId || HUB_HOST_INSTANCE_KEY;
		let remote: ReturnType<typeof quickServiceRemoteTarget> | undefined;
		if (serverId) {
			// "connect", like the same probe in check-port: the platform SSHes to the server with its own credentials to list
			// its listening ports and Docker state, which "read" alone (a member narrowed to read-only) must not trigger.
			const access = await assertServerTeamAccess(session, serverId, "connect");
			if (!access.ok) return access.response;
			remote = quickServiceRemoteTarget(access.server);
		} else {
			// No serverId means the hub host's own daemon — shared platform
			// infrastructure. Its installed-service list alone discloses the control
			// plane's topology.
			const hubAccess = assertHubHostDockerAccess(session);
			if (!hubAccess.ok) {
				// A customer operator arrives here on the page's first load, before
				// any node is picked. Hand back only the nodes they may install on so
				// the page can move to one of them; nothing about the hub host leaves.
				return NextResponse.json({
					catalog: [],
					remoteCatalog: [],
					installed: [],
					usedPorts: [],
					docker: null,
					servers: await listInstallTargets(session),
					selectedServerId: null,
					instanceKey: null,
					hubHostDenied: true,
					publicHost: config.app.publicQuickServiceHost ?? null,
				});
			}
		}
		const installedRows = await listQuickServices(instanceKey, remote?.expectedTeamId ?? null);
		// The page never read envJson, and it holds the generated administrator passwords of every installed service
		// (MinIO, n8n, Pi-hole ...): only how many variables there are leaves the server.
		const installed = installedRows.map(({ envJson, ...row }) => ({ ...row, envKeyCount: countEnvKeys(envJson) }));
		const installedMap = new Map(installed.map((s) => [s.slug, s]));

		// Local catalog
		const catalog = SERVICE_CATALOG.map((t) => ({
			slug: t.slug,
			name: t.name,
			category: t.category,
			icon: t.icon,
			description: t.description,
			image: t.image,
			defaultPort: t.defaultPort,
			internalPort: t.internalPort ?? null,
			path: t.path,
			envKeyCount: Object.keys(t.envJson ?? {}).length,
			volumesJson: t.volumesJson,
			extraPorts: t.extraPorts ?? [],
			status: installedMap.has(t.slug) ? installedMap.get(t.slug)!.status : "available",
			id: installedMap.get(t.slug)?.id ?? null,
			containerId: installedMap.get(t.slug)?.containerId ?? null,
			port: installedMap.get(t.slug)?.port ?? null,
			error: installedMap.get(t.slug)?.error ?? null,
			source: "local",
		}));

		// Remote catalog (from synced app sources)
		const remoteApps = await getRemoteApps();
		const remoteCatalog = remoteApps.map((app) => ({
			slug: app.slug,
			revision: templateRevision(normalizedAppToTemplate(app)),
			name: app.name,
			category: app.category,
			icon: app.icon,
			description: app.description,
			image: app.image,
			defaultPort: app.defaultPort,
			internalPort: app.internalPort ?? null,
			path: app.path,
			envKeyCount: Object.keys(app.envJson ?? {}).length,
			volumesJson: app.volumesJson,
			extraPorts: app.extraPorts ?? [],
			status: installedMap.has(app.slug) ? installedMap.get(app.slug)!.status : "available",
			id: installedMap.get(app.slug)?.id ?? null,
			containerId: installedMap.get(app.slug)?.containerId ?? null,
			port: installedMap.get(app.slug)?.port ?? null,
			error: installedMap.get(app.slug)?.error ?? null,
			source: app.sourceName,
			stars: app.stars,
			monthlyPulls: app.monthlyPulls,
		}));

		// Multi-tenant: never return other teams' server id/name/host in the
		// install target picker. Admins (team:manage) still see everything via
		// serverTeamWhere(); unassigned legacy hosts are manager-only.
		// While a service installs, every open tab polls this route every 3 s;
		// the port inventory and the Docker environment probe (an SSH session
		// each on a remote target) are reused for a short while (A6-06).
		const probeKey = JSON.stringify([instanceKey, remote?.expectedTeamId, remote && quickServiceEndpointFingerprint(remote.endpoint)]);
		const [usedPorts, docker, servers] = await Promise.all([
			// An unreachable or Windows server answers the probe with an error; the list of services must still load.
			cachedProbe(usedPortsCache, probeKey, USED_PORTS_TTL_MS, () => (remote ? getRemoteUsedPorts(remote).catch(() => []) : getUsedPorts())),
			cachedProbe(dockerStatusCache, probeKey, DOCKER_STATUS_TTL_MS, () => getDockerEnvironmentStatusFor(remote ?? { kind: "local" })),
			listInstallTargets(session),
		]);
		return NextResponse.json({
			catalog,
			remoteCatalog,
			installed,
			usedPorts,
			docker,
			servers,
			selectedServerId: serverId || null,
			instanceKey,
			publicHost: config.app.publicQuickServiceHost ?? null,
		});
	});
}

/** POST /api/quick-services — install a service (local or remote) */
export async function POST(request: Request) {
	return withApiRoute(request, {
		permission: "docker:manage",
		rateLimit: GENERAL_WRITE_LIMIT,
		bodySchema: installSchema,
		onError(error: unknown) {
			if (error instanceof ReviewChangedError) {
				return NextResponse.json({ error: error.message, reviewChanged: true }, { status: 409 });
			}
			const message = getErrorMessage(error, "installedFailed");
			const isPortError =
				error instanceof ConflictError ||
				(message.includes("port") && message.includes("in use"));
			const status =
				error instanceof AppError ? error.status : isPortError ? 409 : 500;
			return NextResponse.json(
				{ error: message, portConflict: isPortError },
				{ status },
			);
		},
	}, async ({ session, body }) => {
		const { slug, customPort } = body;
		const serverId = body.serverId?.trim() || "";
		const instanceKey = serverId || HUB_HOST_INSTANCE_KEY;
		let remote: ReturnType<typeof quickServiceRemoteTarget> | undefined;
		if (!serverId) {
			// Installing on the hub host runs `docker run` against the platform's own
			// daemon, and two catalogue templates (Portainer, Gladys) mount that
			// daemon's socket into the container — a container escape onto the control
			// plane for any tenant operator holding docker:manage.
			const hubAccess = assertHubHostDockerAccess(session);
			if (!hubAccess.ok) return hubAccess.response;
		}

		// First try local catalog
		let template = SERVICE_CATALOG.find((t) => t.slug === slug);
		let revision: string | undefined;

		// If not found locally, try remote apps
		if (!template) {
			const [remoteApp] = await getRemoteApps(slug);
			if (remoteApp) {
				template = normalizedAppToTemplate(remoteApp);
				revision = templateRevision(template);
			}
		}

		if (revision !== body.revision) throw new ReviewChangedError();
		if (!template) throw new ValidationError(apiCopy("apiCopy.unknown.service.f4ff8c32"));

		// Validate custom port if provided
		if (customPort !== undefined) {
			if (isNaN(customPort) || customPort < 1 || customPort > 65535) {
				throw new ValidationError(apiCopy("apiCopy.invalid.port.please.enter.a.number.between.1.65535.0b227f0a"));
			}
			// Host port probe is only reliable for hub-host.
			if (!serverId) {
				const check = await checkPort(customPort);
				if (!check.available) {
					return NextResponse.json(
						{ error: apiCopy("apiCopy.port.is.already.in.use.please.change.port.and.retry.07290591", { v0: String(customPort), v1: String(check.usedBy) }), portConflict: true, usedBy: check.usedBy },
						{ status: 409 },
					);
				}
			}
		}
		if (serverId) {
			const access = await assertServerTeamAccess(session, serverId, quickServiceCapability.install);
			if (!access.ok) return access.response;
			remote = quickServiceRemoteTarget(access.server);
			const server = await prisma.server.findUnique({ where: { id: serverId, teamId: remote.expectedTeamId, ...remote.endpoint }, select: { enabled: true } });
			if (!server || !server.enabled) throw new ValidationError(apiCopy("apiCopy.target.vps.not.found.or.disabled.398d5671"));
		}

		const prepared = prepareInstallSecrets(template);
		const { job, taskId, reused } = await enqueueQuickServiceJob({
			title: t("backend.quick-service.job.install", { name: template.name }),
			// A hub-host install is platform work (A6-05): booking it under whichever
			// customer the administrator happened to be viewing misfiled the audit.
			teamId: remote?.expectedTeamId ?? null,
			createdBy: session.userId,
			payload: {
				...(remote && { endpointFingerprint: quickServiceEndpointFingerprint(remote.endpoint) }),
				action: "install",
				slug: template.slug,
				template: prepared.template,
				...(revision && { revision }),
				customPort,
				instanceKey,
				serverId: serverId || null,
				installNoticeCredentials: prepared.credentials,
				installNoticeNotes: prepared.notes,
			},
		});
		await auditUserAction(session.userId, "quick_service.install", {
			slug: template.slug,
			templateName: template.name,
			instanceKey,
			serverId: serverId || null,
		}, undefined, remote?.expectedTeamId ?? null);
		// The generated sign-in details are not part of this answer. They were returned here in plaintext while
		// no client showed them: a response body that only ended up in proxy logs and browser tooling. The
		// operator who queued the install gets them, once the container runs, through the reveal link in their
		// notifications (kept for 24 hours, or until they confirm having saved them).
		const credentialsPending = reused
			? job.createdBy === session.userId
			: prepared.credentials.length > 0 || prepared.notes.length > 0;
		return NextResponse.json({
			success: true,
			queued: true,
			reused,
			jobId: job.id,
			taskId,
			status: job.status,
			credentialsPending,
			message: reused ? t("backend.quick-service.job.reused") : t("backend.quick-service.job.installQueued"),
		}, { status: 202 });
	});
}
