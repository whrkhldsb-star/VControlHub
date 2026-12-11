import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { auditUserAction } from "@/lib/audit/service";
import { dockerReadStatus, dockerRequest } from "@/lib/docker/engine-client";
import { withApiRoute } from "@/lib/auth/api-guard";
import { COMMAND_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { assertHubHostDockerAccess } from "@/lib/docker/hub-host-access";

const resourceKindSchema = z.enum(["networks", "volumes"]);
const resourceNameSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.-]+$/);
const getQuerySchema = z.object({
  type: resourceKindSchema,
  name: resourceNameSchema.optional(),
  serverId: z.string().trim().min(1).optional(),
});
const postBodySchema = z.object({
  type: resourceKindSchema,
  action: z.enum(["create", "delete"]),
  name: resourceNameSchema,
  driver: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_.-]+$/).optional(),
  serverId: z.string().trim().min(1).optional(),
});



export async function GET(req: NextRequest) {
  return withApiRoute(req, { permission: "docker:manage", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.docker.resources.60665bd6") }, async ({ session }) => {
    const { type, name, serverId } = parseSearchParams(req, getQuerySchema);
    let expectedTeamId: string | null | undefined;
    let expectedEndpoint: SshEndpointIdentity | undefined;
    if (serverId) {
      const teamAccess = await assertServerTeamAccess(session, serverId, "connect");
      if (!teamAccess.ok) return teamAccess.response;
      expectedTeamId = teamAccess.server.teamId;
      expectedEndpoint = teamAccess.server;
    } else {
      // The hub host's networks/volumes describe shared platform plumbing.
      const hubAccess = assertHubHostDockerAccess(session);
      if (!hubAccess.ok) return hubAccess.response;
    }
    if (type === "networks") {
      const { result } = await dockerRequest(name ? `/networks/${encodeURIComponent(name)}` : "/networks", {
        serverId, expectedTeamId, expectedEndpoint, unavailableData: { networks: [], volumes: [] }, loggerScope: "api:docker:resources",
      });
      return NextResponse.json(result, { status: dockerReadStatus(result) });
    }

    const { result } = await dockerRequest(name ? `/volumes/${encodeURIComponent(name)}` : "/volumes", {
      serverId, expectedTeamId, expectedEndpoint, unavailableData: { networks: [], volumes: [] }, loggerScope: "api:docker:resources",
    });
    return NextResponse.json(result, { status: dockerReadStatus(result) });
  });
}

export async function POST(req: NextRequest) {
  return withApiRoute(
    req,
    { permission: "docker:manage", rateLimit: COMMAND_LIMIT, errorMessage: apiCopy("apiCopy.docker.resource.operation.failed.6769d4ca"), bodySchema: postBodySchema },
    async ({ session, body: input }) => {
      const { type, action, name, driver = type === "networks" ? "bridge" : "local", serverId } = input;

      let expectedTeamId: string | null | undefined;
      let expectedEndpoint: SshEndpointIdentity | undefined;
      if (serverId) {
        const teamAccess = await assertServerTeamAccess(session, serverId, "manage");
        if (!teamAccess.ok) return teamAccess.response;
        expectedTeamId = teamAccess.server.teamId;
        expectedEndpoint = teamAccess.server;
      } else {
        // Removing a hub-host volume can delete another tenant's data.
        const hubAccess = assertHubHostDockerAccess(session);
        if (!hubAccess.ok) return hubAccess.response;
      }

      const isNetwork = type === "networks";
      const path = isNetwork
        ? action === "create"
          ? "/networks/create"
          : `/networks/${encodeURIComponent(name)}`
        : action === "create"
          ? "/volumes/create"
          : `/volumes/${encodeURIComponent(name)}`;
      const method = action === "create" ? "POST" : "DELETE";
      const body = action === "create"
        ? JSON.stringify({ Name: name, Driver: driver })
        : undefined;

      const { result } = await dockerRequest(path, {
        method, body, serverId, expectedTeamId, expectedEndpoint,
        unavailableData: { networks: [], volumes: [] },
        loggerScope: "api:docker:resources",
      });
      if (result.dockerAvailable === false) {
        await auditUserAction(
          session.userId,
          `docker.${isNetwork ? "network" : "volume"}.${action}`,
          { name, driver, serverId: serverId || "hub-host", status: 503, ok: false, dockerAvailable: false },
          action === "delete" ? "WARNING" : "INFO",
          expectedTeamId ?? null,
        );
        return NextResponse.json(
          {
            ok: false,
            status: 503,
            data: { message: result.message ?? "Docker is unavailable" },
            dockerAvailable: false,
            message: result.message ?? "Docker is unavailable",
          },
          { status: 503 },
        );
      }
      await auditUserAction(
        session.userId,
        `docker.${isNetwork ? "network" : "volume"}.${action}`,
        { name, driver, serverId: serverId || "hub-host", status: result.status, ok: result.ok },
        action === "delete" ? "WARNING" : "INFO",
        expectedTeamId ?? null,
      );
      // A non-ok result with a sub-400 status is an upstream anomaly, not a
      // success — coalescing it to 200 (the old behaviour) hid failed
      // create/delete operations behind a green response. Map it to 502.
      return NextResponse.json(result, { status: result.ok ? 200 : result.status >= 400 ? result.status : 502 });
    },
  );
}
