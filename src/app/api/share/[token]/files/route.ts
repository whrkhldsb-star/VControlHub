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
  const file = url.searchParams.get("file");
  const path = await resolveSharedChildPath(token, file);
  if (!path) return new Response(null, { status: 404 });
  const query = new URLSearchParams({ path });
  if (url.searchParams.get("inline") === "1") {
    query.set("inline", "1");
    if (!head && file && url.searchParams.has("quality")) {
      // The playlist names the public child. Only this server uses the resolved path.
      query.set("file", file);
      for (const key of ["quality", "segment"]) {
        for (const value of url.searchParams.getAll(key)) query.append(key, value);
      }
    }
  }
  url.search = query.toString();
  const forwarded = new Request(url, { method: request.method, headers: request.headers, signal: request.signal });
  return (head ? inspectShare : downloadShare)(forwarded, { params: Promise.resolve({ token }) });
}

export function GET(request: Request, context: Context) {
  return serveChild(request, context, false);
}

export function HEAD(request: Request, context: Context) {
  return serveChild(request, context, true);
}
