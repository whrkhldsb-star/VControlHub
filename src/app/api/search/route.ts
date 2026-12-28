import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { tokenRoutePermissions } from "@/lib/auth/token-route-permissions";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { searchGlobal, type SearchHit } from "@/lib/search/service";
import { playbookHref } from "@/lib/ui/deep-links";
import { quickServiceSearchHref } from "./quick-service-href";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const searchQuerySchema = z.object({
  q: z.string().trim().min(1).max(80),
  limit: z.coerce.number().int().min(1).max(20).default(8),
});

const icons = { server: "🖥️", playbook: "📘", "quick-service": "⚡" };

function searchResult(hit: SearchHit) {
  const { id, category, label, description } = hit;
  const href = hit.category === "quick-service"
    ? quickServiceSearchHref({ tab: hit.tab, slug: id, name: label, serverId: hit.serverId })
    : category === "playbook"
      ? playbookHref(id, label)
      : `/servers?query=${encodeURIComponent(label)}`;
  return { id: `${category}:${id}`, label, description, href, icon: icons[category], category };
}

export async function GET(request: Request) {
  return withApiRoute(request, { requireAuth: true, tokenPermissions: tokenRoutePermissions["/api/search"], rateLimit: GENERAL_READ_LIMIT, querySchema: searchQuerySchema }, async ({ session, query }) => {
    const hits = await searchGlobal(session, query, {
      servers: sessionHasPermission(session, "server:read"),
      playbooks: sessionHasPermission(session, "playbook:read"),
      quickServices: sessionHasPermission(session, "docker:manage"),
    });
    return jsonResponse({ results: hits.map(searchResult) });
  });
}
