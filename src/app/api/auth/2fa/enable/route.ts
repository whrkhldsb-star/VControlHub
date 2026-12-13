/**
 * 2FA Enable — after verifying the TOTP code, saves the secret to DB.
 * POST /api/auth/2fa/enable  { code, enrollmentToken }
 *
 * The seed comes out of the signed enrollment ticket minted by
 * `/api/auth/2fa/setup`, not out of the request body. Accepting a raw seed here
 * meant a session could bind the account to an authenticator of its own
 * choosing, and the TOTP check was self-referential: whoever supplied the seed
 * could compute a code that matched it.
 */
import { z } from "zod";
import { enableTwoFactor } from "@/lib/auth/two-factor-registration";
import { refreshedSessionResponse } from "@/lib/auth/refreshed-session-response";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { jsonResponse } from "@/lib/http/json-response";

const enableSchema = z.object({
  code: z.string().min(1),
  enrollmentToken: z.string().min(1),
});

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      requireAuth: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("api.auth.twoFactor.enableFailed", locale),
      bodySchema: enableSchema,
    },
    async ({ session, body }) => {
      const result = await enableTwoFactor(session, body, locale);
      if (!result) {
        return jsonResponse({ error: t("api.auth.twoFactor.alreadyEnabled", locale) }, { status: 400 });
      }
      const { credentialBinding, recoveryCodes, revokedApiTokens } = result;
      return refreshedSessionResponse(session, request, { success: true, recoveryCodes, revokedApiTokens }, credentialBinding);
    },
  );
}
