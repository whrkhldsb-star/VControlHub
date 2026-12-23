import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/docker/compose          — list compose projects on hub-host or remote VPS
 * POST /api/docker/compose          — project lifecycle: ps|up|down|start|stop|restart
 *
 * Permission: docker:manage
 */
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import {
  listComposeProjects,
  runComposeProjectAction,
} from "@/lib/docker/compose-projects";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, REMOTE_ACTION_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { authorizeDockerTarget } from "../target";
import { ControlPlaneTargetError } from "@/lib/docker/self-protection";
import { jsonResponse } from "@/lib/http/json-response";

const listQuerySchema = z.object({
  serverId: z.string().trim().min(1).optional(),
});

const actionSchema = z.object({
  project: z.string().trim().min(1).max(128),
  action: z.enum(["ps", "up", "down", "start", "stop", "restart"]),
  serverId: z.string().trim().min(1).optional().nullable(),
  /** Only honored for `down` when compose CLI path is used. */
  removeVolumes: z.boolean().optional(),
  /** Typed confirmation for acting on VControlHub's own Compose project on the hub host. */
  confirmSelfTarget: z.boolean().optional(),
});

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "docker:manage",
      rateLimit: GENERAL_READ_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.list.compose.projects.02edfd31"),
    },
    async ({ session }) => {
      const { serverId } = parseSearchParams(request, listQuerySchema);
      // No serverId means the hub host's own daemon — shared platform
      // infrastructure, not this tenant's.
      const access = await authorizeDockerTarget(session, serverId, "connect");
      if (!access.ok) return access.response;
      const { expectedTeamId, expectedEndpoint } = access.target;
      const result = await listComposeProjects(serverId, expectedTeamId, expectedEndpoint);
      return jsonResponse({
        projects: result.projects,
        dockerScope: result.scope,
        dockerAvailable: result.dockerAvailable,
        message: result.message ?? null,
      });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "docker:manage",
      rateLimit: REMOTE_ACTION_LIMIT,
      bodySchema: actionSchema,
      errorMessage: apiCopy("apiCopy.compose.project.action.failed.aa46095b"),
    },
    async ({ session, body }) => {
      const serverId = body.serverId?.trim() || undefined;
      // `down` on a hub-host project can stop the platform itself.
      const access = await authorizeDockerTarget(session, serverId, "manage");
      if (!access.ok) return access.response;
      const { expectedTeamId, expectedEndpoint } = access.target;
      let result: Awaited<ReturnType<typeof runComposeProjectAction>>;
      try {
        result = await runComposeProjectAction({
          project: body.project,
          action: body.action,
          serverId, expectedTeamId, expectedEndpoint,
          removeVolumes: body.removeVolumes === true,
          confirmSelfTarget: body.confirmSelfTarget === true,
        });
      } catch (error) {
        // A refusal to touch the control plane is not a failed action: nothing was attempted.
        if (error instanceof ControlPlaneTargetError) throw error;
        // A failed or timed-out `down --volumes` left no trace at all.
        if (body.action !== "ps") {
          try {
            await auditUserAction(session.userId, `docker.compose.${body.action}.failed`, {
              project: body.project,
              serverId: serverId ?? "hub-host",
              removeVolumes: body.removeVolumes === true,
              error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
            }, undefined, expectedTeamId ?? null);
          } catch {
            // The original failure is what the caller must see.
          }
        }
        throw error;
      }

      if (body.action !== "ps") {
        await auditUserAction(session.userId, `docker.compose.${body.action}`, {
          project: result.project,
          mode: result.mode,
          serverId: serverId ?? "hub-host",
          removeVolumes: body.removeVolumes === true,
          ...(result.selfTarget ? { selfTarget: true } : {}),
        }, result.selfTarget ? "WARNING" : undefined, expectedTeamId ?? null);
      }

      return jsonResponse({
        success: true,
        ...result,
      });
    },
  );
}
