import { apiCopy, withApiCopyLocale } from "@/lib/i18n/api-copy";
/**
 * 2FA Login Verification — exchange a pending-2fa token + TOTP code for a full session.
 * POST /api/auth/2fa/verify-login { code }
 */
import { clearPendingLogin } from "@/lib/auth/login-cookies";
import { NextResponse } from "next/server";
import { z } from "zod";
import { cookies } from "next/headers";

import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { hostPrefixedCookieName } from "@/lib/auth/cookie-prefix";
import { verifyPending2faToken, createSessionToken, getSessionCookieName, getPending2faCookieName, getConfiguredSessionTtlSeconds } from "@/lib/auth/session";
import { generateCsrfToken, getCsrfCookieName } from "@/lib/auth/csrf";
import { isAcceptableTwoFactorCodeShape, verifyTwoFactorChallenge } from "@/lib/auth/two-factor-challenge";
import { DEFAULT_ROLE_PERMISSIONS, type RoleKey } from "@/lib/auth/rbac";
import { auditUserAction, auditSystemAction } from "@/lib/audit/service";
import {
	checkRateLimitAsync,
	getClientIp,
	rateLimitIpKey,
	LOGIN_RATE_LIMIT,
	isAccountLockedAsync,
	reserveLoginAttemptAsync,
	settleLoginAttemptAsync,
	recordLoginFailureAsync,
	clearLoginFailureAsync,
} from "@/lib/rate-limit";
import { apiCatch, apiError } from "@/lib/http/api-error";
import { requestLocale } from "@/lib/http/api-guard";
import { isRequestHttps } from "@/lib/http/request-https";
import { isCrossSiteFormPost } from "@/lib/http/request-origin";
import { readRequestBodyBuffer } from "@/lib/http/request-body";

const verifyLoginSchema = z.object({ code: z.string().min(1) });
// guardMode: login

const MAX_VERIFY_LOGIN_BODY_BYTES = 4 * 1024;

export async function POST(request: Request) {
	// Not behind withApiRoute, so its messages had no language and were English for everyone: they get the
	// sign-in page's (the locale cookie, then the platform default), as an API route's do.
	return withApiCopyLocale(await requestLocale(request), () => verifyLogin(request));
}

async function verifyLogin(request: Request) {
	try {
		// Defence in depth for the login-CSRF window this route shares with
		// /api/login (both skip the double-submit CSRF check pre-session).
		if (isCrossSiteFormPost(request)) {
			return apiError({
				code: "GENERIC_ERROR",
				message: apiCopy("apiCopy.invalid.input.parameter.d64ebcd8"),
				status: 400,
			});
		}

		// Rate limit 2FA attempts. A bucket of its own: keyed by the bare IP it
		// shared one with the AI chat, so five chat messages from the same
		// address locked every second-factor check behind it out (429).
		const clientIp = getClientIp(request);
		const rateCheck = await checkRateLimitAsync(`login:2fa:${rateLimitIpKey(clientIp)}`, LOGIN_RATE_LIMIT);
		if (!rateCheck.allowed) {
			return apiError({
				code: "RATE_LIMITED",
				message: apiCopy("apiCopy.too.many.verification.attempts.please.try.again.later.a8754aa7"),
				status: 429,
			});
		}

		// request.json() buffers without any byte cap; read bounded instead so a
		// chunked body cannot turn this pre-session endpoint into a memory sink.
		let rawBody: unknown;
		try {
			rawBody = JSON.parse((await readRequestBodyBuffer(request, MAX_VERIFY_LOGIN_BODY_BYTES)).toString("utf8"));
		} catch {
			return apiError({
				code: "VALIDATION_FAILED",
				message: apiCopy("apiCopy.invalid.input.parameter.d64ebcd8"),
				status: 400,
			});
		}
		const parsed = verifyLoginSchema.safeParse(rawBody);
		if (!parsed.success) {
			return apiError({
				code: "VALIDATION_FAILED",
				message: apiCopy("apiCopy.invalid.input.parameter.d64ebcd8"),
				status: 400,
				details: parsed.error.flatten().fieldErrors,
			});
		}
		const { code } = parsed.data;
		if (!isAcceptableTwoFactorCodeShape(code)) {
			return apiError({
				code: "VALIDATION_FAILED",
				message: apiCopy("apiCopy.please.enter.a.valid.verification.or.recovery.code.a10445f6"),
				status: 400,
				details: { fieldErrors: { code: ["format must be a 6-digit authenticator code or recovery code"] } },
			});
		}

		// Read the pending 2FA cookie (preferring __Host- prefixed on HTTPS)
		const cookieStore = await cookies();
		const basePendingName = getPending2faCookieName();
		const hostPendingName = basePendingName.startsWith("__Host-") ? basePendingName : `__Host-${basePendingName}`;
		const pendingCookie =
			(hostPendingName !== basePendingName ? cookieStore.get(hostPendingName) : undefined) ??
			cookieStore.get(basePendingName);
		if (!pendingCookie?.value) {
			return apiError({
				code: "PENDING_2FA_EXPIRED",
				message: apiCopy("apiCopy.session.expired.please.log.in.again.dd2b79a4"),
				status: 401,
			});
		}

		const sessionPayload = await verifyPending2faToken(pendingCookie.value);
		if (!sessionPayload) {
			// Clear the invalid pending cookie
			cookieStore.delete(basePendingName);
			if (hostPendingName !== basePendingName) cookieStore.delete(hostPendingName);
			return apiError({
				code: "PENDING_2FA_EXPIRED",
				message: apiCopy("apiCopy.session.expired.please.log.in.again.dd2b79a4"),
				status: 401,
			});
		}

		// Look up the user's TOTP secret + live role/status snapshot.
		// Pending-2FA tokens embed roles from password-login time; re-load from DB
		// so revocation/disable mid-pending window cannot mint a stale full session.
		const user = await prisma.user.findUnique({
			where: { id: sessionPayload.userId },
			select: {
				twoFactorSecret: true,
				twoFactorEnabled: true,
				twoFactorRecoveryCodes: true,
				status: true,
				username: true,
				mustChangePassword: true,
				currentTeamId: true,
				teamMembership: { select: { teamId: true, team: { select: { deletedAt: true } } } },
				roles: { select: { role: { select: { key: true } } } },
			},
		});

		if (!user || user.status === "DISABLED") {
			cookieStore.delete(getPending2faCookieName());
			return apiError({
				code: "PENDING_2FA_EXPIRED",
				message: apiCopy("apiCopy.session.expired.please.log.in.again.dd2b79a4"),
				status: 401,
			});
		}

		if (!user.twoFactorEnabled || !user.twoFactorSecret) {
			cookieStore.delete(getPending2faCookieName());
			return apiError({
				code: "TWO_FACTOR_DISABLED",
				message: apiCopy("apiCopy.two.factor.verification.is.not.enabled.268de26d"),
				status: 400,
			});
		}

		// The password stage of this login was already paid for — the pending
		// cookie proves it — so hold the account-lockout gate here as well:
		// an attacker holding the password (and a stolen pending cookie) must
		// not get unlimited TOTP guesses just by rotating IPs past the per-IP
		// limiter above.
		const twoFactorLock = await isAccountLockedAsync(user.username, clientIp);
		if (twoFactorLock.locked) {
			cookieStore.delete(getPending2faCookieName());
			return apiError({
				code: "ACCOUNT_LOCKED",
				message: apiCopy("apiCopy.too.many.verification.attempts.please.try.again.later.a8754aa7"),
				status: 429,
			});
		}
		const attempt = await reserveLoginAttemptAsync(user.username, clientIp);
		if (!attempt.reserved) {
			cookieStore.delete(getPending2faCookieName());
			return apiError({
				code: "ACCOUNT_LOCKED",
				message: apiCopy("apiCopy.too.many.verification.attempts.please.try.again.later.a8754aa7"),
				status: 429,
			});
		}

		// An authenticator code first (sealed seed; legacy plaintext still
		// accepted), then a one-use recovery code, consumed atomically. Shared with
		// the 2FA disable / regenerate routes so the two factors stay interchangeable.
		let challengeResult: Awaited<ReturnType<typeof verifyTwoFactorChallenge>>;
		let attemptSettled = false;
		try {
			challengeResult = await verifyTwoFactorChallenge({
				userId: sessionPayload.userId,
				code,
				sealedSecret: user.twoFactorSecret,
				storedRecoveryCodes: user.twoFactorRecoveryCodes,
			});
			attemptSettled = true;
			await settleLoginAttemptAsync(attempt.reservation, !challengeResult.valid);
		} finally {
			if (!attemptSettled) {
				await settleLoginAttemptAsync(attempt.reservation, false);
			}
		}
		const { valid, usedRecoveryCode } = challengeResult;
		if (!valid) {
			const isAdminUser = (user.roles ?? []).some((entry) => entry.role.key === "admin");
			const liveMemberTeamId = user.teamMembership === undefined
			? (user.currentTeamId ?? null)
			: (user.teamMembership && !user.teamMembership.team?.deletedAt ? user.teamMembership.teamId : null);
			// A platform administrator's failed code is a platform event too (see /api/login), not the selected customer's.
			const failedAuditTeamId = isAdminUser ? null : liveMemberTeamId;
			await auditSystemAction("auth.2fa_failed", { userId: sessionPayload.userId, ip: clientIp }, "WARNING", failedAuditTeamId);
			// Count 2FA misses against the account lockout (same counter the
			// password stage uses). Without this, a leaked password plus IP
			// rotation reduces 2FA to an offline guess of a 6-digit space.
			const lockResult = await recordLoginFailureAsync(user.username, clientIp);
			if (lockResult.locked) {
				cookieStore.delete(getPending2faCookieName());
				await auditSystemAction("auth.account_locked", { username: user.username, ip: clientIp, stage: "2fa", scope: lockResult.scope, failCount: lockResult.failCount, accountFailCount: lockResult.accountFailCount }, "WARNING");
				return apiError({
					code: "ACCOUNT_LOCKED",
					message: apiCopy("apiCopy.too.many.verification.attempts.please.try.again.later.a8754aa7"),
					status: 429,
				});
			}
			return apiError({
				code: "TWO_FACTOR_INVALID_CODE",
				message: apiCopy("apiCopy.verifycodeerror.11ef6ba1"),
				status: 400,
			});
		}

		// ── 2FA verified — create full session from live DB state ──
		const liveRoles = user.roles
			.map((entry) => entry.role.key)
			.filter((key): key is RoleKey => key in DEFAULT_ROLE_PERMISSIONS);

		const liveMemberTeamId = user.teamMembership === undefined
			? (user.currentTeamId ?? null)
			: (user.teamMembership && !user.teamMembership.team?.deletedAt ? user.teamMembership.teamId : null);
		const resolvedTeamId = liveRoles.includes("admin") ? user.currentTeamId : liveMemberTeamId;
		const rememberSession = sessionPayload.remember === true;
		const sessionMaxAge = await getConfiguredSessionTtlSeconds(rememberSession);
		const token = await createSessionToken(
			{
				userId: sessionPayload.userId,
				username: user.username,
				roles: liveRoles,
				mustChangePassword: user.mustChangePassword,
				currentTeamId: resolvedTeamId,
			},
			{ remember: rememberSession, credentialBinding: sessionPayload.credentialBinding },
		);
		const csrfToken = generateCsrfToken();
		const cookieSecure = isRequestHttps(request);

		// Clear the pending 2FA cookie
		cookieStore.delete(basePendingName);
		if (hostPendingName !== basePendingName) cookieStore.delete(hostPendingName);

		await auditUserAction(
			sessionPayload.userId,
			usedRecoveryCode ? "auth.login_2fa_recovery_ok" : "auth.login_2fa_ok",
			{ username: user.username, ip: clientIp },
			undefined,
			// Platform administrators' sign-ins are platform events (see /api/login).
			liveRoles.includes("admin") ? null : liveMemberTeamId,
		);

		const response = NextResponse.json({ success: true });
		const baseSessionName = getSessionCookieName();
		const sessionWriteName = hostPrefixedCookieName(baseSessionName, cookieSecure, !config.auth.sessionCookieName);
		response.cookies.set(sessionWriteName, token, {
			httpOnly: true,
			sameSite: "lax",
			path: "/",
			maxAge: sessionMaxAge,
			secure: cookieSecure,
		});
		if (cookieSecure && sessionWriteName !== baseSessionName) {
			response.cookies.set(baseSessionName, "", {
				httpOnly: true,
				sameSite: "lax",
				path: "/",
				maxAge: 0,
				secure: true,
			});
		}
		const baseCsrfName = getCsrfCookieName();
		const csrfWriteName = hostPrefixedCookieName(baseCsrfName, cookieSecure);
		response.cookies.set(csrfWriteName, csrfToken, {
			sameSite: "lax",
			path: "/",
			maxAge: sessionMaxAge,
			secure: cookieSecure,
		});
		if (cookieSecure && csrfWriteName !== baseCsrfName) {
			response.cookies.set(baseCsrfName, "", {
				sameSite: "lax",
				path: "/",
				maxAge: 0,
				secure: true,
			});
		}
		clearPendingLogin(response, cookieSecure);
		await clearLoginFailureAsync(user.username, clientIp);
		return response;
	} catch (error) {
		// apiCatch with 500 fallback logs the error and returns INTERNAL_ERROR
		return apiCatch(error, 500, "Verification failed, please retry");
	}
}
