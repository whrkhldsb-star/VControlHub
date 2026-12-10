import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * Docker containers API — list, inspect, start/stop/restart, logs.
 * Uses Docker Engine API via Node.js HTTP over unix socket /var/run/docker.sock
 * Zero child_process calls — pure Node.js HTTP, no curl, no injection risk.
 *
 * GET /api/docker/containers — list containers
 * GET /api/docker/containers?id=xxx — inspect one container
 * POST /api/docker/containers — start/stop/restart {id, action}
 * GET /api/docker/containers?logs=xxx — get container logs
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { auditUserAction } from "@/lib/audit/service";
import { dockerReadStatus, dockerRequest, type DockerEngineResult } from "@/lib/docker/engine-client";
import { parseDockerStats } from "@/lib/docker/stats";
import { withApiRoute } from "@/lib/http/api-guard";
import { COMMAND_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { assertHubHostDockerAccess } from "@/lib/docker/hub-host-access";
import {
  annotateControlPlane, assertControlPlaneActionAllowed, classifyControlPlane, findAddressedContainer, HubTargetUnverifiedError,
  resolveHubHostTarget, type SelfProtectionContainer,
} from "@/lib/docker/self-protection";

const containerActionSchema = z.object({
  id: z.string().min(1),
  action: z.enum(["start", "stop", "restart", "remove"]),
  serverId: z.string().trim().min(1).optional(),
  /**
   * The operator typed the container's name to confirm a restart (or a stop of the database and the other
   * services) of VControlHub's own control plane on the hub host. Ignored everywhere else.
   */
  confirmSelfTarget: z.boolean().optional(),
});



/** Validate Docker container ID: only allow hex chars and names (alphanumeric + _.-) */
function isValidDockerId(value: string): boolean {
  return /^[a-zA-Z0-9_.-]+$/.test(value) && value.length <= 128;
}

/** Validate tail parameter: only allow positive integers */
function isValidTail(value: string): boolean {
  return /^\d{1,5}$/.test(value) && parseInt(value, 10) <= 50000;
}

/** What an audit row says about the container an action addressed, beside its id. */
type AddressedContainer = { name: string | null; image: string | null };

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * The name and image of the container an action addresses, for its audit row: an id says little to whoever reads
 * the log later, and a removed container cannot be looked up any more. Taken from the list already read for the hub
 * host's self-protection, else asked of the engine; null when neither answers (the action is not held up).
 */
async function addressedContainer(
  id: string,
  target: { serverId?: string; expectedTeamId?: string | null; expectedEndpoint?: SshEndpointIdentity },
  listed: SelfProtectionContainer[] | null,
): Promise<AddressedContainer> {
  // The daemon's own list, read a moment ago, is the answer when there is one: no second request.
  if (listed) {
    const found = findAddressedContainer(listed, id) as (SelfProtectionContainer & { Image?: unknown }) | undefined;
    return { name: textOrNull(found?.Names?.[0]?.replace(/^\//, "")), image: textOrNull(found?.Image) };
  }
  try {
    const { result } = await dockerRequest(`/containers/${id}/json`, {
      ...target, unavailableData: null, loggerScope: "api:docker:containers", timeoutMs: 5_000,
    });
    const data = result.ok && result.data && typeof result.data === "object"
      ? result.data as { Name?: unknown; Config?: { Image?: unknown } | null }
      : null;
    const name = textOrNull(data?.Name);
    return { name: name ? name.replace(/^\//, "") : null, image: textOrNull(data?.Config?.Image) };
  } catch {
    return { name: null, image: null };
  }
}

/** The container's name for an audit row, and its image when it is known (a removed container's says what it ran). */
function containerAuditFields(container: AddressedContainer | null): { containerName: string | null; image?: string } {
  return { containerName: container?.name ?? null, ...(container?.image ? { image: container.image } : {}) };
}

/**
 * Call Docker Engine API via Node.js HTTP over unix socket.
 * No curl, no child_process — pure Node.js http.request.
 */
export async function GET(req: NextRequest) {
  return withApiRoute(
    req,
    { permission: "docker:manage", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.docker.api.requestfailed.ddbf5845") },
    async ({ session }) => {
      const { id, logs, stats, tail: tailRaw, serverId } = parseSearchParams(
        req,
        z.object({
          id: z.string().trim().min(1).optional(),
          logs: z.string().trim().min(1).optional(),
          stats: z.string().trim().min(1).optional(),
          tail: z.string().trim().min(1).optional(),
          serverId: z.string().trim().min(1).optional(),
        }),
      );
      const tail = tailRaw && isValidTail(tailRaw) ? tailRaw : "100";

      // Validate container IDs to prevent path traversal
      if (id && !isValidDockerId(id)) {
        return NextResponse.json(
          { error: apiCopy("apiCopy.invalid.container.id.format.380f636e") },
          { status: 400 },
        );
      }
      if (logs && !isValidDockerId(logs)) {
        return NextResponse.json(
          { error: apiCopy("apiCopy.invalid.container.id.format.380f636e") },
          { status: 400 },
        );
      }
      if (stats && !isValidDockerId(stats)) {
        return NextResponse.json(
          { error: apiCopy("apiCopy.invalid.container.id.format.380f636e") },
          { status: 400 },
        );
      }

      // Remote VPS Docker must stay inside the caller's team (same as SFTP/SSH);
      // the hub host belongs to no team, so it needs platform-manager rights.
      let expectedTeamId: string | null | undefined;
      let expectedEndpoint: SshEndpointIdentity | undefined;
      if (serverId) {
        const teamAccess = await assertServerTeamAccess(session, serverId, "connect");
        if (!teamAccess.ok) return teamAccess.response;
        expectedTeamId = teamAccess.server.teamId;
        expectedEndpoint = teamAccess.server;
      } else {
        const hubAccess = assertHubHostDockerAccess(session);
        if (!hubAccess.ok) return hubAccess.response;
      }

      if (stats) {
        const { result: statsResult } = await dockerRequest(
          `/containers/${stats}/stats?stream=false`,
          { serverId, expectedTeamId, expectedEndpoint, unavailableData: {}, loggerScope: "api:docker:containers" },
        );
        if (!statsResult.ok) return NextResponse.json(statsResult, { status: dockerReadStatus(statsResult) });
        // Engine-unreachable is reported as ok:true + dockerAvailable:false with
        // empty data; surfacing that as a parsed stats object shows fabricated
        // 0% CPU/mem instead of an honest "Docker unavailable" signal.
        if (statsResult.dockerAvailable === false) {
          return NextResponse.json(
            {
              ok: false,
              status: 503,
              dockerAvailable: false,
              message: statsResult.message ?? "Docker is unavailable",
            },
            { status: 503 },
          );
        }
        const { result: detailResult } = await dockerRequest(
          `/containers/${stats}/json`,
          { serverId, expectedTeamId, expectedEndpoint, unavailableData: {}, loggerScope: "api:docker:containers" },
        );
        if (!detailResult.ok) return NextResponse.json(detailResult, { status: dockerReadStatus(detailResult) });
        const detailData =
          detailResult.data && typeof detailResult.data === "object"
            ? (detailResult.data as { Name?: string })
            : {};
        const name = detailData.Name?.replace(/^\//, "") || stats.slice(0, 12);
        return NextResponse.json({
          ok: true,
          status: statsResult.status,
          data: parseDockerStats(
            stats,
            name,
            statsResult.data as Record<string, unknown>,
          ),
        });
      }

      if (logs) {
        const { result: logsResult, scope: logsScope } = await dockerRequest(
          `/containers/${logs}/logs?stdout=true&stderr=true&tail=${tail}`,
          { serverId, expectedTeamId, expectedEndpoint, unavailableData: {}, loggerScope: "api:docker:containers", decode: "docker-logs" },
        );
        return NextResponse.json({ ...logsResult, dockerScope: logsScope }, { status: dockerReadStatus(logsResult) });
      }

      if (id) {
        const { result: inspectResult, scope: inspectScope } = await dockerRequest(
          `/containers/${id}/json`,
          { serverId, expectedTeamId, expectedEndpoint, unavailableData: {}, loggerScope: "api:docker:containers" },
        );
        // Config.Env carries database passwords and generated admin credentials
        // (A6-04): only a caller who may manage the target sees it, as the quick
        // service list already hides env values from everyone else.
        const manageAccess = serverId ? await assertServerTeamAccess(session, serverId, "manage") : null;
        const canManage = manageAccess
          ? manageAccess.ok && manageAccess.server.teamId === expectedTeamId
          : sessionHasPermission(session, "docker:manage");
        const data = inspectResult.data;
        if (!canManage && data && typeof data === "object" && "Config" in data) {
          const config = (data as { Config?: { Env?: unknown } }).Config;
          if (config && typeof config === "object" && Array.isArray(config.Env)) {
            config.Env = config.Env.map((entry) => {
              const text = String(entry);
              const separator = text.indexOf("=");
              return separator < 0 ? text : text.slice(0, separator) + "=***";
            });
          }
        }
        return NextResponse.json({ ...inspectResult, dockerScope: inspectScope }, { status: dockerReadStatus(inspectResult) });
      }

      const { result: listResult, scope: listScope } = await dockerRequest(
        "/containers/json?all=true",
        { serverId, expectedTeamId, expectedEndpoint, unavailableData: [], loggerScope: "api:docker:containers" },
      );
      // On the hub host the list includes VControlHub's own containers: mark them, so the page can say so
      // before anyone stops the service they are using.
      const listed = !serverId && listResult.ok && Array.isArray(listResult.data)
        ? { ...listResult, data: annotateControlPlane(listResult.data as SelfProtectionContainer[]) }
        : listResult;
      return NextResponse.json({ ...listed, dockerScope: listScope }, { status: dockerReadStatus(listResult) });
    },
  );
}

export async function POST(req: NextRequest) {
  return withApiRoute(
    req,
    {
      permission: "docker:manage",
      rateLimit: COMMAND_LIMIT,
      errorMessage: apiCopy("apiCopy.docker.operation.failed.c1019727"),
      bodySchema: containerActionSchema,
    },
    async ({ session, body }) => {
      const { id, action, serverId, confirmSelfTarget } = body;

      // Validate container ID to prevent path traversal
      if (!isValidDockerId(id)) {
        return NextResponse.json(
          { error: apiCopy("apiCopy.invalid.container.id.format.380f636e") },
          { status: 400 },
        );
      }

      let expectedTeamId: string | null | undefined;
      let expectedEndpoint: SshEndpointIdentity | undefined;
      if (serverId) {
        const teamAccess = await assertServerTeamAccess(session, serverId, "manage");
        if (!teamAccess.ok) return teamAccess.response;
        expectedTeamId = teamAccess.server.teamId;
        expectedEndpoint = teamAccess.server;
      } else {
        // stop/remove against the hub host hits the platform's own containers.
        const hubAccess = assertHubHostDockerAccess(session);
        if (!hubAccess.ok) return hubAccess.response;
      }

      // The hub host runs VControlHub itself. Stopping or removing the container this API answers from cannot
      // be undone from here, and the database and the other services need a typed confirmation.
      let selfTarget = false;
      let containers: SelfProtectionContainer[] | null = null;
      // What the engine is asked to act on. On the hub host: the full id of the container the guard checked, never
      // the request's own spelling (the daemon takes id prefixes this route does not match).
      let engineId = id;
      // The hub host's engine did not answer the list: reported as unavailable below, and nothing is sent to it.
      let unavailable: DockerEngineResult | null = null;
      if (!serverId && action !== "start") {
        let listed: DockerEngineResult;
        try {
          ({ result: listed } = await dockerRequest("/containers/json?all=true", {
            unavailableData: [], loggerScope: "api:docker:containers",
          }));
        } catch {
          // Without the list nothing says whether the target is VControlHub itself: the action is not sent.
          throw new HubTargetUnverifiedError();
        }
        if (listed.dockerAvailable === false) {
          unavailable = listed;
        } else {
          if (!listed.ok || !Array.isArray(listed.data)) throw new HubTargetUnverifiedError();
          containers = listed.data as SelfProtectionContainer[];
          // A target the list does not hold is refused here (404): it is never left to the daemon to resolve.
          const addressed = resolveHubHostTarget(containers, id);
          assertControlPlaneActionAllowed({ containers, targets: [addressed], action, confirmSelfTarget });
          selfTarget = classifyControlPlane(containers).has(addressed.Id);
          engineId = addressed.Id;
        }
      }

      // The name and image for the audit row: from the list when one was read, else asked of the engine — before a
      // removal (a removed container cannot be looked up), after any other action (so it does not hold the action up).
      const nameTarget = { serverId, expectedTeamId, expectedEndpoint };
      const lookUpNameFirst = Boolean(containers) || action === "remove";
      const nameBefore = lookUpNameFirst ? await addressedContainer(id, nameTarget, containers) : null;

      const actionMap: Record<string, { path: string; method: string }> = {
        start: { path: `/containers/${engineId}/start`, method: "POST" },
        stop: { path: `/containers/${engineId}/stop`, method: "POST" },
        restart: { path: `/containers/${engineId}/restart`, method: "POST" },
        remove: { path: `/containers/${engineId}?force=true`, method: "DELETE" },
      };

      const target = actionMap[action]!;
      const { result } = unavailable ? { result: unavailable } : await dockerRequest(target.path, {
        method: target.method,
        serverId, expectedTeamId, expectedEndpoint,
        unavailableData: {},
        loggerScope: "api:docker:containers",
      });
      const addressed = lookUpNameFirst || result.dockerAvailable === false
        ? nameBefore
        : await addressedContainer(id, nameTarget, null);
      // Engine unavailable is not a successful lifecycle action (do not 200 + ok:true).
      if (result.dockerAvailable === false) {
        await auditUserAction(
          session.userId,
          `docker.container.${action}`,
          {
            containerId: id,
            ...containerAuditFields(addressed),
            serverId: serverId || "hub-host",
            status: 503,
            ok: false,
            dockerAvailable: false,
          },
          action === "remove" ? "WARNING" : "INFO",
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
        `docker.container.${action}`,
        {
          containerId: id,
          ...containerAuditFields(addressed),
          serverId: serverId || "hub-host",
          status: result.status,
          ok: result.ok,
          ...(selfTarget ? { selfTarget: true } : {}),
        },
        action === "remove" || selfTarget ? "WARNING" : "INFO",
        expectedTeamId ?? null,
      );
      // 304 is what Docker answers to starting a running or stopping a stopped container: the wanted state already
      // holds. A 304 cannot carry a body (NextResponse.json threw a TypeError, shown as a 500 "Docker operation
      // failed"), so it is reported as the success it is.
      if (result.status === 304) return NextResponse.json({ ...result, ok: true, unchanged: true }, { status: 200 });
      // A failed result whose status is not an error status (an answer the remote curl output could not be read
      // from gives NaN) is an upstream fault, not a response this route can pass on: NaN made NextResponse.json throw.
      return NextResponse.json(result, { status: result.ok ? 200 : result.status >= 400 ? result.status : 502 });
    },
  );
}
