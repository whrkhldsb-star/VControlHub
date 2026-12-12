export const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const VERIFY_TIMEOUT_MS = 10_000;

export type TurnstileConfig = { siteKey: string; secretKey: string };

export type SiteverifyResult = { success?: boolean; "error-codes"?: string[] };

export async function siteverify(secret: string, response: string, remoteIp?: string): Promise<SiteverifyResult> {
  const body = new URLSearchParams({ secret, response });
  if (remoteIp) body.set("remoteip", remoteIp);
  const reply = await fetch(TURNSTILE_SITEVERIFY_URL, { method: "POST", body, signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
  if (!reply.ok) throw new Error(`siteverify HTTP ${reply.status}`);
  return (await reply.json()) as SiteverifyResult;
}

/**
 * Whether Cloudflare knows this secret: asked with a token that cannot be
 * valid, a good secret answers "invalid-input-response", a wrong one
 * "invalid-input-secret". Null when it is fine or Cloudflare cannot be reached.
 */
export async function checkTurnstileSecret(secret: string): Promise<"invalid-secret" | null> {
  try {
    const result = await siteverify(secret, "vcontrolhub-secret-check");
    return result["error-codes"]?.includes("invalid-input-secret") ? "invalid-secret" : null;
  } catch {
    return null;
  }
}
