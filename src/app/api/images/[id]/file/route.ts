import { getApiSession } from "@/lib/auth/api-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { hasBearerAuthorization, verifyBearerToken } from "@/lib/auth/bearer-token";
import { withApiRoute } from "@/lib/auth/api-guard";
import { serveImageFile } from "@/lib/image-bed/serve-file";
import { apiCopy, currentApiRequestLocale } from "@/lib/i18n/api-copy";
import { escapeHtml } from "@/lib/sanitize/escape-html";

export const dynamic = "force-dynamic";

async function privateImageAccess(request: Request) {
  const bearerRequested = hasBearerAuthorization(request);
  const tokenAuth = bearerRequested
    ? await verifyBearerToken(request, "image:read")
    : null;
  const session = tokenAuth?.session ??
    (bearerRequested ? null : await getApiSession());
  if (!session || session.mustChangePassword || !sessionHasPermission(session, "image:read")) return null;
  const canManageImages = sessionHasPermission(session, "media:manage") || sessionHasPermission(session, "team:manage");
  return { session, canManageImages };
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(request, {}, async () => {
    const response = await serveImageFile(request, (await params).id, () => privateImageAccess(request));
    if (response.status !== 404 || !request.headers.get("accept")?.includes("text/html")) return response;

    const message = escapeHtml(apiCopy("apiCopy.image.not.found.or.inaccessible.034fcf62"));
    return new Response(`<!doctype html><html lang="${currentApiRequestLocale() ?? "en"}">
      <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${message}</title><style>
        :root { color-scheme: light dark; font: 1rem system-ui; }
        body { margin: 0; min-height: 100svh; display: grid; place-items: center; }
        main { padding: 1.5rem; text-align: center; } h1 { font-size: 1.4rem; }
      </style><main>VControlHub<h1>${message}</h1></main></html>`, {
      status: 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        Vary: "Accept, Cookie, Authorization",
      },
    });
  });
}
