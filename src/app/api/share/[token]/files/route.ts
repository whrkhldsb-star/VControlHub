import { GET as downloadShare, HEAD as inspectShare } from "@/app/api/share/[token]/route";
import { rateLimitResponse, withRateLimit } from "@/lib/http/rate-limit-presets";
import { resolveSharedChildPath } from "@/lib/share-link/child-path";

type Context = { params: Promise<{ token: string }> };

// guardMode: public
// Public links identify a child relative to the shared folder. Its root stays server-side and the
// existing download handler enforces the ticket, directory boundary, sandbox CSP, and quota.
async function serveChild(request: Request, { params }: Context, head: boolean) {
  const { token } = await params;
  const limit = await withRateLimit(request, { bucketKey: "share-child", windowMs: 60_000, maxRequests: 120 });
  if (!limit.allowed) return rateLimitResponse(limit.retryAfterMs);
  const url = new URL(request.url);
  const path = await resolveSharedChildPath(token, url.searchParams.get("file"));
  if (!path) return new Response(null, { status: 404 });
  const inline = url.searchParams.get("inline") === "1";
  url.search = "";
  url.searchParams.set("path", path);
  if (inline) url.searchParams.set("inline", "1");
  const forwarded = new Request(url, { method: request.method, headers: request.headers, signal: request.signal });
  return (head ? inspectShare : downloadShare)(forwarded, { params: Promise.resolve({ token }) });
}

export function GET(request: Request, context: Context) {
  return serveChild(request, context, false);
}

export function HEAD(request: Request, context: Context) {
  return serveChild(request, context, true);
}
