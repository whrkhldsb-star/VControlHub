import { quickServiceRemoteTarget } from "@/lib/quick-service/target-identity";
import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { checkQuickServicePort } from "@/lib/quick-service/port-check";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { assertHubHostDockerAccess } from "@/lib/docker/hub-host-access";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const checkPortQuerySchema = z
	.object({
		port: z.coerce.number().int().min(1).max(65535).optional(),
		action: z.enum(["check", "allocate", "used-ports"]).optional(),
		preferred: z.coerce.number().int().min(1).max(65535).optional(),
		serverId: z.string().min(1).optional(),
	})
	.transform((value) => ({
		port: value.port,
		action: value.action ?? "check",
		preferred: value.preferred,
		serverId: value.serverId,
	}));

/** GET /api/quick-services/check-port?port=XXX — real-time port availability check */
export async function GET(request: Request) {
	return withApiRoute(request, { permission: "docker:manage", rateLimit: GENERAL_READ_LIMIT, errorStatus: 500, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8") }, async ({ session }) => {
		const query = parseSearchParams(request, checkPortQuerySchema);
		const { serverId } = query;
		let remote: ReturnType<typeof quickServiceRemoteTarget> | undefined;
		if (serverId) {
			const access = await assertServerTeamAccess(session, serverId, "connect");
			if (!access.ok) return access.response;
			remote = quickServiceRemoteTarget(access.server);
		} else {
			// The hub host's used-port list is a port scan of the control plane.
			const hubAccess = assertHubHostDockerAccess(session);
			if (!hubAccess.ok) return hubAccess.response;
		}

		return jsonResponse(await checkQuickServicePort(query, remote));
	});
}
