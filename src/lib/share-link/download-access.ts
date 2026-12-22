import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";

import { ForbiddenError } from "@/lib/errors";
import { apiError } from "@/lib/http/api-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { rateLimitResponse, type RateLimitConfig } from "@/lib/http/rate-limit-presets";
import { readRequestBodyBuffer } from "@/lib/http/request-body";
import { readCookie } from "@/lib/http/request-cookie";
import { isRequestHttps } from "@/lib/http/request-https";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { getClientIp, rateLimitIpKey } from "@/lib/rate-limit";
import { getRateLimitStore } from "@/lib/rate-limit/store";
import { SharePasswordRequiredError } from "./download-accounting";
import {
  createShareDownloadTicket,
  getShareDownloadTicketCookieName,
  getShareViewPassCookieName,
  readShareDownloadTicket,
  readShareViewPass,
  SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS,
} from "./download-ticket";
import { authorizeShareDownload, resolveShareToken } from "./service";

export type ShareDownloadRequest = {
  request: Request;
  token: string;
  tokenHash: string;
  locale: Locale;
};

export type ResolvedShare = Awaited<ReturnType<typeof resolveShareToken>>;

/** Wrong passwords one client may try on one share before it has to wait. */
const SHARE_PASSWORD_LIMIT: RateLimitConfig = { maxRequests: 8, windowMs: 15 * 60_000 };
/** Guesses one client may make across every share: made-up tokens count too, so they cannot buy fresh per-share budgets. */
const SHARE_PASSWORD_CLIENT_LIMIT: RateLimitConfig = { maxRequests: 40, windowMs: 15 * 60_000 };
const SHARE_PASSWORD_MAX_BODY_BYTES = 1024;

/**
 * Password guesses are throttled per share AND per client. Keyed directly: the
 * previous fake-request trick put `${ip}:share:${token}` into x-forwarded-for,
 * which normalizeClientIp rejects once it exceeds 64 characters (tokens are 48),
 * so every guess for a share landed in one shared "unknown" bucket and eight
 * wrong guesses from anyone locked that share for everybody for 15 minutes.
 *
 * Only a wrong guess is charged. Every attempt used to count, the
 * right password included, so a visitor who unlocked a folder a few times in a
 * quarter of an hour was locked out of it like an attacker. A place is reserved
 * before the password is checked, so parallel guesses cannot outrun the budget,
 * and given back when the password was right.
 */
async function reserveSharePasswordAttempt(clientIp: string, tokenHash: string) {
  const store = getRateLimitStore();
  const ipBucket = rateLimitIpKey(clientIp);
  const ticket = randomUUID();
  // The per-client budget is taken first and in its own namespace: its keys grow only with the number of
  // clients, so requests for made-up tokens cannot evict it, and they spend it like any other guess.
  const clientKey = `share-password-client:${ipBucket}`;
  const shareKey = `share-password:${tokenHash}:${ipBucket}`;
  const { windowMs } = SHARE_PASSWORD_LIMIT;
  if (!(await store.reserveChallenge(clientKey, ticket, SHARE_PASSWORD_CLIENT_LIMIT.windowMs, SHARE_PASSWORD_CLIENT_LIMIT.maxRequests))) {
    return { allowed: false as const, retryAfterMs: SHARE_PASSWORD_CLIENT_LIMIT.windowMs };
  }
  if (!(await store.reserveChallenge(shareKey, ticket, windowMs, SHARE_PASSWORD_LIMIT.maxRequests))) {
    await store.settleChallenge(clientKey, ticket, false, SHARE_PASSWORD_CLIENT_LIMIT.windowMs, SHARE_PASSWORD_CLIENT_LIMIT.maxRequests);
    return { allowed: false as const, retryAfterMs: windowMs };
  }
  return {
    allowed: true as const,
    /** `failed`: the password was wrong, or the link does not exist. */
    settle: async (failed: boolean) => {
      await store.settleChallenge(shareKey, ticket, failed, windowMs, SHARE_PASSWORD_LIMIT.maxRequests);
      await store.settleChallenge(clientKey, ticket, failed, SHARE_PASSWORD_CLIENT_LIMIT.windowMs, SHARE_PASSWORD_CLIENT_LIMIT.maxRequests);
    },
  };
}

/**
 * Whether a refused attempt is charged to the budget. Everything is, a made-up link included, except the
 * one refusal that is made before the password is looked at: a link that only allows viewing.
 */
function isFailedPasswordGuess(error: unknown) {
  return !(error instanceof ForbiddenError);
}

/** A link followed in a browser tab, as opposed to a download, a media element or a script. */
export function isDocumentNavigation(request: Request) {
  const destination = request.headers.get("sec-fetch-dest");
  if (destination) return destination === "document";
  return request.headers.get("sec-fetch-mode") === "navigate";
}

const passwordAuthorizationSchema = z.object({
  password: z.string().min(1).max(128),
});

async function parsePasswordAuthorization(request: Request) {
  try {
    const text = (await readRequestBodyBuffer(request, SHARE_PASSWORD_MAX_BODY_BYTES)).toString("utf8");
    return passwordAuthorizationSchema.safeParse(text ? JSON.parse(text) : null);
  } catch {
    return passwordAuthorizationSchema.safeParse(null);
  }
}

export async function authorizeShare({ request, token, tokenHash, locale }: ShareDownloadRequest) {
  const parsed = await parsePasswordAuthorization(request);
  if (!parsed.success) {
    return apiError({ code: "VALIDATION_FAILED", message: t("backend.shareLink.passwordRequired", locale), status: 400 });
  }

  const clientIp = getClientIp(request);
  const attempt = await reserveSharePasswordAttempt(clientIp, tokenHash);
  if (!attempt.allowed) return rateLimitResponse(attempt.retryAfterMs);
  try {
    const share = await authorizeShareDownload(token, parsed.data.password, {
      ip: clientIp ?? undefined,
      userAgent: request.headers.get("user-agent") ?? undefined,
    }).then(
      async (found) => { await attempt.settle(false); return found; },
      async (error: unknown) => { await attempt.settle(isFailedPasswordGuess(error)); throw error; },
    );
    const response = NextResponse.json({ success: true });
    response.headers.set("cache-control", "no-store");
    response.cookies.set(getShareDownloadTicketCookieName(), createShareDownloadTicket({
      shareId: share.id,
      tokenHash,
      // Bound to this password: changing it ends the unlock.
      passwordHash: share.passwordHash,
    }), {
      httpOnly: true,
      sameSite: "lax",
      secure: isRequestHttps(request),
      path: "/",
      maxAge: SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS,
    });
    return response;
  } catch (err) {
    const message = getErrorMessage(err, t("apiShareToken.invalidToken", locale));
    return apiError({ code: err instanceof ForbiddenError ? "FORBIDDEN" : "NOT_FOUND", message, status: err instanceof ForbiddenError ? 403 : 404 });
  }
}

/** Resolve the password or ticket without spending a download until the target is known. */
export async function resolveShareDownloadAccess(
  { request, token, tokenHash, locale }: ShareDownloadRequest,
  head: boolean,
) {
  const clientIp = getClientIp(request);
  // Password travels in the x-share-password header, or (for browsers) the
  // HttpOnly download-ticket cookie minted by the POST gate. It is NEVER read
  // from the query string: a `?password=` secret leaks into proxy/access logs,
  // the Referer header, and browser history. Programmatic callers use the
  // header; the UI uses the POST→cookie flow (share-password-gate.tsx).
  const password = request.headers.get("x-share-password")?.trim() || undefined;
  const ticket = readCookie(request, getShareDownloadTicketCookieName());
  const ticketGrant = ticket ? readShareDownloadTicket(ticket, tokenHash) : null;
  const authorizedShareId = ticketGrant?.shareId ?? null;
  // What this browser was already counted for: the signed pass a counted download hands out.
  const viewPass = readShareViewPass(readCookie(request, getShareViewPassCookieName()), tokenHash);
  const userAgent = request.headers.get("user-agent") ?? undefined;
  // A preview-only link is opened for an inline look; every other request on it stays refused.
  const inlineRequested = new URL(request.url).searchParams.get("inline") === "1";
  let attempt: Awaited<ReturnType<typeof reserveSharePasswordAttempt>> | undefined;
  try {
    if (password) {
      attempt = await reserveSharePasswordAttempt(clientIp, tokenHash);
      if (!attempt.allowed) return rateLimitResponse(attempt.retryAfterMs);
    }
    const share = await resolveShareToken(
      token,
      password,
      { ip: clientIp ?? undefined, userAgent },
      // The limit is judged below, once it is known which file is asked for and whether this browser
      // was already counted for it.
      {
        authorizedShareId,
        ...(ticketGrant ? { authorizedPasswordFingerprint: ticketGrant.passwordFingerprint } : {}),
        claimDownload: false,
        ignoreDownloadLimit: true,
        allowPreview: inlineRequested,
      },
    );
    if (attempt?.allowed) await attempt.settle(false);
    return { share, clientIp, userAgent, authorizedShareId, viewPass };
  } catch (err) {
    if (attempt?.allowed) await attempt.settle(isFailedPasswordGuess(err));
    const locked = err instanceof SharePasswordRequiredError;
    // A link followed in a tab goes back to the share's page, which says why: the unlock ran out (it asks for the
    // password again), or the link was withdrawn or has expired. A tab used to save this refusal's JSON as a file
    // named after the token; a script and the page's own check still get the JSON.
    if (!head && isDocumentNavigation(request)) {
      return new Response(null, { status: 303, headers: { location: `/share/${encodeURIComponent(token)}${locked ? "?relock=1" : ""}`, "cache-control": "no-store" } });
    }
    const message = getErrorMessage(err, t("apiShareToken.invalidToken", locale));
    const refused = apiError({ code: err instanceof ForbiddenError ? "FORBIDDEN" : "NOT_FOUND", message, status: err instanceof ForbiddenError ? 403 : 404 });
    // For the page's own check before a download: ask for the password, do not show an error.
    if (locked) refused.headers.set("x-share-locked", "1");
    return refused;
  }
}
