import { quickServiceCapability, quickServiceRemoteTarget } from "@/lib/quick-service/target-identity";
import { ReviewChangedError } from "@/lib/quick-service/template-revision";
import { getQuickServiceCatalog, getQuickServiceInstallTargets } from "@/lib/quick-service/catalog-service";
import { queueQuickServiceInstall, resolveInstallTemplate } from "@/lib/quick-service/install-request";
import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";
import { jsonResponse } from "@/lib/http/json-response";

const installSchema = z.object({
  slug: z.string().min(1),
  revision: z.string().max(128).optional(),
  customPort: z.number().int().min(1).max(65535).optional(),
  /** empty/undefined = hub-host; otherwise Server.id */
  serverId: z.string().min(1).optional().nullable(),
});

import { checkPort } from "@/lib/quick-service/service";
import { AppError, ConflictError } from "@/lib/errors";
import { withApiRoute } from "@/lib/auth/api-guard";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { GENERAL_WRITE_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { mayUseHubHostDocker } from "@/lib/docker/hub-host-access";
import { authorizeDockerServer } from "@/lib/docker/target";
import { getErrorMessage } from "@/lib/http/error-message";

export const dynamic = "force-dynamic";

/** GET /api/quick-services — list catalog + installed + remote services */
export async function GET(request: Request) {
  return withApiRoute(request, { permission: "docker:manage", rateLimit: GENERAL_READ_LIMIT, errorStatus: 500, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8") }, async ({ session }) => {
    const url = new URL(request.url);
    const serverId = url.searchParams.get("serverId")?.trim() || undefined;
    // No serverId means the hub host's own daemon, whose installed-service list alone discloses the control plane's
    // topology. A customer operator arrives here on the page's first load, before any node is picked: they get only
    // the nodes they may install on, so the page can move to one of them.
    if (!serverId && !mayUseHubHostDocker(session)) return jsonResponse(await getQuickServiceInstallTargets(session));
    // "connect", like the same probe in check-port: the platform SSHes to the server with its own credentials to list
    // its listening ports and Docker state, which "read" alone (a member narrowed to read-only) must not trigger.
    const server = await authorizeDockerServer(session, serverId, "connect");
    return jsonResponse(await getQuickServiceCatalog(session, server ? quickServiceRemoteTarget(server) : undefined));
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
        return jsonResponse({ error: error.message, reviewChanged: true }, { status: 409 });
      }
      const message = getErrorMessage(error, "installedFailed");
      const isPortError =
        error instanceof ConflictError ||
        (message.includes("port") && message.includes("in use"));
      const status =
        error instanceof AppError ? error.status : isPortError ? 409 : 500;
      return jsonResponse(
        { error: message, portConflict: isPortError },
        { status },
      );
    },
  }, async ({ session, body }) => {
    const { slug, customPort } = body;
    const serverId = body.serverId?.trim() || "";
    // On the hub host this runs `docker run` against the platform's own daemon (see hub-host-access).
    const server = await authorizeDockerServer(session, serverId || undefined, quickServiceCapability.install);
    const remote = server ? quickServiceRemoteTarget(server) : undefined;

    const template = await resolveInstallTemplate(slug, body.revision);

    // The schema took an integer port of 1-65535. The host port probe is only reliable for the hub host.
    if (customPort !== undefined) {
      if (!serverId) {
        const check = await checkPort(customPort);
        if (!check.available) {
          return jsonResponse(
            { error: apiCopy("apiCopy.port.is.already.in.use.please.change.port.and.retry.07290591", { v0: String(customPort), v1: String(check.usedBy) }), portConflict: true, usedBy: check.usedBy },
            { status: 409 },
          );
        }
      }
    }
    const result = await queueQuickServiceInstall({
      userId: session.userId, apiTokenId: verifiedBearerTokenId(session), template, customPort, revision: body.revision, remote,
    });
    return jsonResponse(result, { status: 202 });
  });
}
