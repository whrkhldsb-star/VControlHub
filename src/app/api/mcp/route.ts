/**
 * POST /api/mcp — the Model Context Protocol endpoint for outside AI agents (Claude Code, Codex and others):
 * JSON-RPC over Streamable HTTP, authenticated only by a personal API token, each tool held to the permissions of
 * the REST route it stands for (src/lib/mcp). GET and DELETE answer 405: there is no event stream and no session.
 */
// guardMode: bearer
import { withApiRoute } from "@/lib/auth/api-guard";
import { config } from "@/lib/config/env";
import { GENERAL_READ_LIMIT, REMOTE_ACTION_LIMIT, withRateLimit } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { handleMcpPost, mcpMethodNotAllowed } from "@/lib/mcp/endpoint";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { resolveWebDavPublicOrigin } from "@/lib/webdav/public-origin";
import { localApiCaller } from "./call-api";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7") },
    async ({ requestId }) => {
      // Where the owner opens the website: the configured public URL, else what this request says about itself.
      const { origin } = resolveWebDavPublicOrigin({ baseUrl: config.app.baseUrl, headers: request.headers });
      return handleMcpPost(request, {
        requestId,
        publicOrigin: origin,
        callApi: localApiCaller(request),
        links: {
          commandRequest: (id) => `${origin}${commandRequestHref(id)}`,
          page: (path) => `${origin}${path.startsWith("/") ? path : `/${path}`}`,
        },
        // The budget POST /api/commands spends, in the same bucket: an agent gets no second allowance.
        spendCommandBudget: () => withRateLimit(request, { ...REMOTE_ACTION_LIMIT, bucketKey: "/api/commands" }),
      });
    },
  );
}

export async function GET(request: Request) {
  return withApiRoute(request, { rateLimit: GENERAL_READ_LIMIT }, async () => mcpMethodNotAllowed());
}

export async function DELETE(request: Request) {
  return withApiRoute(request, { rateLimit: GENERAL_READ_LIMIT }, async () => mcpMethodNotAllowed());
}
