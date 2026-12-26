import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { getPlatformDefaults } from "@/lib/settings/platform-defaults";
import { readPublicLogo } from "@/lib/settings/platform-logo";

/** Public branding only. The query string versions the browser cache and never selects the upstream URL. */
export async function GET(request: Request) {
  return withApiRoute(request, { rateLimit: GENERAL_READ_LIMIT }, async () => {
    const { logo } = await getPlatformDefaults();
    const image = await readPublicLogo(logo, request.headers.get("host"));
    if (!image) return new Response(null, { status: 307, headers: { Location: "/icon.png", "Cache-Control": "no-store" } });
    return new Response(new Uint8Array(image), {
      headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=60", "X-Content-Type-Options": "nosniff" },
    });
  });
}
