import { apiError } from "@/lib/http/api-error";
import { rateLimitResponse, withRateLimit, type RateLimitConfig } from "@/lib/http/rate-limit-presets";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { serveShareDownload } from "@/lib/share-link/download";
import { authorizeShare, type ShareDownloadRequest } from "@/lib/share-link/download-access";
import { hashShareToken } from "@/lib/share-link/service";

export const dynamic = "force-dynamic";
// guardMode: public

function shareTokenLimit(tokenHash: string): RateLimitConfig {
  return { bucketKey: `share-access:${tokenHash}`, maxRequests: 60, windowMs: 60_000 };
}

type Context = { params: Promise<{ token: string }> };

/** The token is the credential. Count every request before looking up the share. */
async function withShareToken(
  request: Request,
  { params }: Context,
  handle: (input: ShareDownloadRequest) => Promise<Response>,
) {
  // The share service also reads this locale when it explains a refusal.
  const locale = await getServerLocale();
  return withApiCopyLocale(locale, async () => {
    const { token } = await params;
    const tokenHash = hashShareToken(token);
    const tokenRateLimit = await withRateLimit(request, shareTokenLimit(tokenHash));
    if (!tokenRateLimit.allowed) return rateLimitResponse(tokenRateLimit.retryAfterMs);
    if (!token || token.length < 10) {
      return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidToken", locale), status: 400 });
    }
    return handle({ request, token, tokenHash, locale });
  });
}

/** Exchange a password for an HttpOnly ticket so the browser can stream the subsequent GET. */
export async function POST(request: Request, context: Context) {
  return withShareToken(request, context, authorizeShare);
}

export async function GET(request: Request, context: Context) {
  return withShareToken(request, context, (input) => serveShareDownload(input, false));
}

/** An explicit HEAD keeps link checks from opening streams and spending a download. */
export async function HEAD(request: Request, context: Context) {
  return withShareToken(request, context, (input) => serveShareDownload(input, true));
}
