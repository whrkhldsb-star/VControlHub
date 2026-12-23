import { ambientCopyLocale } from "@/lib/i18n/ambient-locale";
import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { checkServerNow } from "@/lib/server/monitor";
import { assertServerTeamAccess, isCurrentServerEndpoint } from "@/lib/server/team-access";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const serverMonitorQuerySchema = z.object({
  serverId: z.string().trim().min(1, "Missing serverId"),
});

/**
 * A DIRECT node's probe is a real SSH login plus the sampling script. Every
 * open server page probed each visible card on its own timer; one
 * probe now serves every caller for a short while, and the route is limited.
 * What it says is worded for its first caller, so callers in another language
 * have a probe of their own.
 */
const MONITOR_CACHE_MS = 30_000;
const monitorCache = new Map<string, { at: number; value: Promise<Awaited<ReturnType<typeof checkServerNow>>> }>();

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "server:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8") },
    async ({ session }) => {
      const { serverId } = parseSearchParams(request, serverMonitorQuerySchema);
      const teamAccess = await assertServerTeamAccess(session, serverId);
      if (!teamAccess.ok) return teamAccess.response;

      const now = Date.now();
      const endpoint = teamAccess.server;
      const key = JSON.stringify([ambientCopyLocale(), serverId, endpoint.teamId, endpoint.host, endpoint.port, endpoint.username,
        endpoint.hostKeySha256, endpoint.managementMode, endpoint.agentTokenHash]);
      const cached = monitorCache.get(key);
      let value = cached?.value;
      if (!cached || !value || now - cached.at >= MONITOR_CACHE_MS) {
        value = checkServerNow(serverId, endpoint);
        monitorCache.set(key, { at: now, value });
        value.catch(() => { if (monitorCache.get(key)?.value === value) monitorCache.delete(key); });
        if (monitorCache.size > 500) monitorCache.delete(monitorCache.keys().next().value!);
      }
      const metrics = await value;
      if (!(await isCurrentServerEndpoint(endpoint))) return jsonResponse({ error: apiCopy("apiCopy.server.not.found.d7783f94") }, { status: 404 });
      return jsonResponse(metrics);
    },
  );
}
