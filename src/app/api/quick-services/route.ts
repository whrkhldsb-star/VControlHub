import { quickServiceCapability, quickServiceRemoteTarget } from "@/lib/quick-service/target-identity";
import { ReviewChangedError } from "@/lib/quick-service/template-revision";
import { getQuickServiceCatalog, getQuickServiceInstallTargets } from "@/lib/quick-service/catalog-service";
import { queueQuickServiceInstall, resolveInstallTemplate } from "@/lib/quick-service/install-request";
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

import { checkPort } from "@/lib/quick-service/service";
import { AppError, ConflictError, ValidationError } from "@/lib/errors";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { assertHubHostDockerAccess } from "@/lib/docker/hub-host-access";
import { getErrorMessage } from "@/lib/http/error-message";

export const dynamic = "force-dynamic";

/** GET /api/quick-services — list catalog + installed + remote services */
export async function GET(request: Request) {
	return withApiRoute(request, { permission: "docker:manage", rateLimit: GENERAL_READ_LIMIT, errorStatus: 500, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8") }, async ({ session }) => {
		const url = new URL(request.url);
		const serverId = url.searchParams.get("serverId")?.trim() || "";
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
				return NextResponse.json(await getQuickServiceInstallTargets(session));
			}
		}
		return NextResponse.json(await getQuickServiceCatalog(session, remote));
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
		let remote: ReturnType<typeof quickServiceRemoteTarget> | undefined;
		if (!serverId) {
			// Installing on the hub host runs `docker run` against the platform's own
			// daemon, and two catalogue templates (Portainer, Gladys) mount that
			// daemon's socket into the container — a container escape onto the control
			// plane for any tenant operator holding docker:manage.
			const hubAccess = assertHubHostDockerAccess(session);
			if (!hubAccess.ok) return hubAccess.response;
		}

		const template = await resolveInstallTemplate(slug, body.revision);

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
		}

		const result = await queueQuickServiceInstall({
			userId: session.userId, template, customPort, revision: body.revision, remote,
		});
		return NextResponse.json(result, { status: 202 });
	});
}
