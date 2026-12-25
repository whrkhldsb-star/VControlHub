/** Shared by issuers and gateways; never match wildcard, suffix or forwarded host. */
export function wsOriginAllowed(origin: string | undefined, allowed: readonly string[]): boolean {
  const value = origin?.trim().toLowerCase();
  return !!value && allowed.some(entry => entry.trim().toLowerCase() === value);
}

export const WS_ORIGIN_REFUSAL = "GATEWAY_ORIGIN_NOT_CONFIGURED";

/** Only this public 403 reason has a user-facing setup message. */
export function wsOriginGuidance(status: number, body: Record<string, unknown>): string | null {
  return status === 403 && body.reason === WS_ORIGIN_REFUSAL && typeof body.message === "string"
    ? body.message.trim().slice(0, 400) || null : null;
}
