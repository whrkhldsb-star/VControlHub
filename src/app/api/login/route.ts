import { clearPendingLogin } from "@/lib/auth/login-cookies";
import { NextResponse } from "next/server";
import { z } from "zod";

import { authenticateUser } from "@/lib/auth/service";
import { hostPrefixedCookieName } from "@/lib/auth/cookie-prefix";
import { createSessionToken, getSessionCookieName, createPending2faToken, getPending2faCookieName, getConfiguredSessionTtlSeconds } from "@/lib/auth/session";
import { config } from "@/lib/config/env";
import { auditUserAction, auditSystemAction } from "@/lib/audit/service";
import { createLogger } from "@/lib/logging";
import {
	checkRateLimitAsync,
	getClientIp,
	rateLimitIpKey,
	LOGIN_RATE_LIMIT,
	LOGIN_SLOW_RATE_LIMIT,
	isAccountLockedAsync,
	settleLoginAttemptAsync,
	clearLoginFailureAsync,
} from "@/lib/rate-limit";
import { recordLoginFailureAsync, reserveLoginAttemptAsync } from "@/lib/auth/login-lockout";
import { generateCsrfToken, getCsrfCookieName } from "@/lib/auth/csrf";
import { isRequestHttps } from "@/lib/http/request-https";
import { isCrossSiteFormPost } from "@/lib/http/request-origin";
import { safeRelativeRedirectPath } from "@/lib/http/redirect-path";
import {
	MAX_NON_FILE_FORM_BYTES,
	readRequestBodyBuffer,
	RequestBodyTooLargeError,
} from "@/lib/http/request-body";
import { requestLocale } from "@/lib/settings/request-locale";
import { t } from "@/lib/i18n/service-translations";
import { normalizeUserPreferencesForSession } from "@/lib/preferences/user-preferences";
import { getTurnstileConfig, TURNSTILE_RESPONSE_FIELD, verifyTurnstileToken } from "@/lib/auth/turnstile";

const logger = createLogger("api:login");
/** Longest account name the user-management API accepts (src/lib/user/schema.ts). */
const MAX_ACCOUNT_USERNAME_LENGTH = 40;
// guardMode: login

const loginFormSchema = z.object({
	username: z.string().min(1, "Username is required").max(256, "Username is too long"),
	password: z.string().min(1, "Password is required"),
	next: z.string().optional(),
	remember: z.string().optional(),
});

/** Which field of the sign-in form was refused, as the code /login shows a sentence for (see LOGIN_ERROR_DETAILS). */
function loginFormIssueCode(issue: { path?: PropertyKey[]; code?: string } | undefined): "username_required" | "username_too_long" | "password_required" {
	if (issue?.path?.[0] === "password") return "password_required";
	return issue?.code === "too_big" ? "username_too_long" : "username_required";
}

function safeNextPath(nextValue: FormDataEntryValue | null) {
	// Rejects protocol-relative forms in either slash direction (`//host`,
	// `/\host` — WHATWG normalizes backslashes) plus control characters; see
	// safeRelativeRedirectPath.
	return safeRelativeRedirectPath(typeof nextValue === "string" ? nextValue : "/");
}

function redirectWithRelativeLocation(path: string, status: 303 = 303) {
	const response = NextResponse.redirect("http://127.0.0.1" + path, status);
	response.headers.set("location", path);
	return response;
}

export async function POST(request: Request) {
	try {
		// Login-CSRF guard: /api/login is exempt from the double-submit CSRF
		// check in proxy.ts (no session exists yet to mint a token from), so a
		// cross-site top-level form post with the attacker's credentials could
		// otherwise install their session on the victim's browser. Reject any
		// request that explicitly identifies as cross-site; non-browser clients
		// (no Sec-Fetch-Site/Origin/Referer) are unaffected.
		if (isCrossSiteFormPost(request)) {
			const params = new URLSearchParams({ error: "invalid" });
			return redirectWithRelativeLocation(`/login?${params.toString()}`);
		}

		// Rate limiting — check both fast and slow windows
		const clientIp = getClientIp(request);
		const clientIpBucket = rateLimitIpKey(clientIp);
		// Keep the fast and slow windows in separate buckets. Sharing the raw IP
		// makes one login consume two entries and causes premature lockouts.
		const fastCheck = await checkRateLimitAsync(`login:fast:${clientIpBucket}`, LOGIN_RATE_LIMIT);
		const slowCheck = await checkRateLimitAsync(`login:slow:${clientIpBucket}`, LOGIN_SLOW_RATE_LIMIT);

		if (!fastCheck.allowed || !slowCheck.allowed) {
			const retryAfter = Math.ceil(Math.max(
				fastCheck.allowed ? 0 : fastCheck.retryAfterMs,
				slowCheck.allowed ? 0 : slowCheck.retryAfterMs,
			) / 1000);
			const params = new URLSearchParams({ error: "rate_limited" });
			// No teamId by design: this fires before authentication, so there is no
			// customer to attribute it to. See buildAuditWhere in lib/audit/service.
			await auditSystemAction("auth.login_rate_limited", { ip: clientIp, retryAfter }, "WARNING");
			const response = redirectWithRelativeLocation(`/login?${params.toString()}`);
			response.headers.set("Retry-After", String(retryAfter));
			return response;
		}

		// Guard: only parse form data for valid content types
		const contentType = request.headers.get("content-type") ?? "";
		if (!contentType.includes("multipart/form-data") && !contentType.includes("application/x-www-form-urlencoded")) {
			return redirectWithRelativeLocation("/login?error=invalid");
		}
		// formData() buffers the complete stream. Enforce the limit while reading
		// too: chunked requests can omit Content-Length altogether.
		let boundedBody: Buffer;
		try {
			boundedBody = await readRequestBodyBuffer(request, MAX_NON_FILE_FORM_BYTES);
		} catch (error) {
			if (error instanceof RequestBodyTooLargeError) {
				return new Response(t("backend.request.bodyTooLarge", await requestLocale(request)), { status: 413 });
			}
			throw error;
		}
		const formData = await new Request(request.url, {
			method: "POST",
			headers: { "content-type": contentType },
			body: new Uint8Array(boundedBody),
		}).formData();
		const formRaw = {
			username: String(formData.get("username") ?? ""),
			password: String(formData.get("password") ?? ""),
			next: formData.get("next") instanceof File ? undefined : (formData.get("next") as string | null) ?? undefined,
			remember: formData.get("remember") instanceof File ? undefined : (formData.get("remember") as string | null) ?? undefined,
		};
		const parsed = loginFormSchema.safeParse(formRaw);
		if (!parsed.success) {
			// A code the login page turns into a sentence in its language; it used to carry the schema's English
			// sentence, which the page did not show at all.
			const params = new URLSearchParams({ error: "invalid", detail: loginFormIssueCode(parsed.error.issues[0]) });
			return redirectWithRelativeLocation(`/login?${params.toString()}`);
		}
		const { password } = parsed.data;
		// A name longer than any account's can match nothing: answer like any other wrong login without
		// keeping any state for it (failure counters, audit rows) keyed on attacker-sized text.
		if (parsed.data.username.trim().length > MAX_ACCOUNT_USERNAME_LENGTH || parsed.data.username.includes("\u0000")) {
			return redirectWithRelativeLocation("/login?error=invalid");
		}
		// What lockout counters and audit rows record: the account name as the lookup reads it.
		const username = parsed.data.username.trim();
		const rememberSession = parsed.data.remember === "on" || parsed.data.remember === "true" || parsed.data.remember === "1";
		const sessionMaxAge = await getConfiguredSessionTtlSeconds(rememberSession);
		const requestedNextPath = safeNextPath(formData.get("next"));

		// Human verification first: a bot then never reaches the password
		// check, nor counts towards the account's lockout.
		const turnstile = await getTurnstileConfig();
		if (turnstile) {
			const verdict = await verifyTurnstileToken(turnstile, formData.get(TURNSTILE_RESPONSE_FIELD), clientIp === "unknown" ? undefined : clientIp);
			if (!verdict.ok) {
				await auditSystemAction("auth.login_captcha_failed", { username, ip: clientIp, reason: verdict.reason.slice(0, 120) }, "WARNING");
				const params = new URLSearchParams(requestedNextPath === "/" ? { error: "captcha" } : { error: "captcha", next: requestedNextPath });
				return redirectWithRelativeLocation(`/login?${params.toString()}`);
			}
			if (verdict.unverified) await auditSystemAction("auth.login_captcha_unverified", { username, ip: clientIp }, "WARNING");
		}

		// Check account lockout and atomically reserve an attempt slot before
		// running bcrypt so concurrent bursts cannot outrun the account-wide cap.
		const lockCheck = await isAccountLockedAsync(username, clientIp);
		if (lockCheck.locked) {
			const remainingMin = Math.ceil((lockCheck.lockedUntil! - Date.now()) / 60000);
			const params = new URLSearchParams({ error: "locked", minutes: String(remainingMin) });
			return redirectWithRelativeLocation(`/login?${params.toString()}`);
		}
		const attempt = await reserveLoginAttemptAsync(username, clientIp);
		if (!attempt.reserved) {
			const remainingMin = Math.max(1, Math.ceil((attempt.lockedUntil - Date.now()) / 60000));
			const params = new URLSearchParams({ error: "locked", minutes: String(remainingMin) });
			return redirectWithRelativeLocation(`/login?${params.toString()}`);
		}

		let user: Awaited<ReturnType<typeof authenticateUser>>;
		let attemptSettled = false;
		try {
			user = await authenticateUser({ username: parsed.data.username, password });
			if (!user) {
				attemptSettled = true;
				await settleLoginAttemptAsync(attempt.reservation, true);
			} else {
				attemptSettled = true;
				await settleLoginAttemptAsync(attempt.reservation, false);
			}
		} finally {
			if (!attemptSettled) {
				await settleLoginAttemptAsync(attempt.reservation, false);
			}
		}
		if (!user) {
			// Account lockout: record failure and check
			const lockResult = await recordLoginFailureAsync(username, clientIp);
			if (lockResult.locked) {
				const remainingMin = Math.ceil((lockResult.lockedUntil! - Date.now()) / 60000);
				await auditSystemAction("auth.account_locked", { username, ip: clientIp, scope: lockResult.scope, failCount: lockResult.failCount, accountFailCount: lockResult.accountFailCount }, "WARNING");
				const params = new URLSearchParams({ error: "locked", minutes: String(remainingMin) });
				return redirectWithRelativeLocation(`/login?${params.toString()}`);
			}
			await auditSystemAction("auth.login_failed", { username, ip: clientIp, failCount: lockResult.failCount }, "WARNING");
			const invalidPath = new URLSearchParams(
				requestedNextPath === "/"
					? { error: "invalid" }
					: { error: "invalid", next: requestedNextPath },
			);
			return redirectWithRelativeLocation(`/login?${invalidPath.toString()}`);
		}

		// authenticateUser() already normalizes preferences, but repeat the role
		// check at the redirect boundary so an alternative auth implementation or
		// a stale saved value can never make login land on an inaccessible page.
		const nextPath = requestedNextPath === "/"
			? normalizeUserPreferencesForSession(user.preferences, user).defaultPage
			: requestedNextPath;

		// Log successful password stage
		// A platform administrator's sign-in is a platform event: filing it under whichever customer
		// they last selected put their address and times into that customer's audit log.
		const auditTeamId = user.roles.includes("admin") ? null : user.currentTeamId;
		await auditUserAction(user.id, "auth.login_password_ok", { username, ip: clientIp }, undefined, auditTeamId);

		// ── 2FA Check ──
		// If the user has 2FA enabled, redirect to the verification page
		// instead of creating a full session right away.
		if (user.twoFactorEnabled && user.hasTwoFactorSecret) {
			// Do NOT clear the failure counter yet: the login is not complete
			// until the second factor passes, and verify-login counts its own
			// misses into the same account-lockout bucket.
			const pendingToken = await createPending2faToken({
				userId: user.id,
				username: user.username,
				roles: user.roles,
				mustChangePassword: user.mustChangePassword,
				currentTeamId: user.currentTeamId,
				remember: rememberSession,
			}, { credentialBinding: user.credentialBinding });
			const cookieSecure = isRequestHttps(request);
			const params = new URLSearchParams({ next: nextPath });
			const response = redirectWithRelativeLocation(`/login/verify-2fa?${params.toString()}`);
			const pendingCookieName = hostPrefixedCookieName(getPending2faCookieName(), cookieSecure);
			response.cookies.set(pendingCookieName, pendingToken, {
				httpOnly: true,
				sameSite: "lax",
				secure: cookieSecure,
				path: "/",
				maxAge: 5 * 60, // 5-minute expiry for 2FA pending token
			});
			if (cookieSecure && pendingCookieName !== getPending2faCookieName()) {
				response.cookies.set(getPending2faCookieName(), "", {
					httpOnly: true,
					sameSite: "lax",
					secure: true,
					path: "/",
					maxAge: 0,
				});
			}
			return response;
		}

		// ── No 2FA — create full session ──
		const token = await createSessionToken({
			userId: user.id,
			username: user.username,
			roles: user.roles,
			mustChangePassword: user.mustChangePassword,
			currentTeamId: user.currentTeamId,
		}, { remember: rememberSession, credentialBinding: user.credentialBinding });

		const cookieSecure = isRequestHttps(request);
		const response = redirectWithRelativeLocation(nextPath);
		const baseSessionName = getSessionCookieName();
		const sessionWriteName = hostPrefixedCookieName(baseSessionName, cookieSecure, !config.auth.sessionCookieName);
		response.cookies.set(sessionWriteName, token, {
			httpOnly: true,
			sameSite: "lax",
			secure: cookieSecure,
			path: "/",
			maxAge: sessionMaxAge,
		});
		if (cookieSecure && sessionWriteName !== baseSessionName) {
			response.cookies.set(baseSessionName, "", {
				httpOnly: true,
				sameSite: "lax",
				secure: true,
				path: "/",
				maxAge: 0,
			});
		}
		// Set CSRF token cookie (non-HttpOnly so JS can read it for headers)
		const csrfToken = generateCsrfToken();
		const baseCsrfName = getCsrfCookieName();
		const csrfWriteName = hostPrefixedCookieName(baseCsrfName, cookieSecure);
		response.cookies.set(csrfWriteName, csrfToken, {
			httpOnly: false,
			sameSite: "lax",
			secure: cookieSecure,
			path: "/",
			maxAge: sessionMaxAge,
		});
		if (cookieSecure && csrfWriteName !== baseCsrfName) {
			response.cookies.set(baseCsrfName, "", {
				httpOnly: false,
				sameSite: "lax",
				secure: true,
				path: "/",
				maxAge: 0,
			});
		}
		clearPendingLogin(response, cookieSecure);
		await clearLoginFailureAsync(username, clientIp);
		return response;
	} catch (e) {
		logger.error("login failed with system error", e);
		return redirectWithRelativeLocation("/login?error=system");
	}
}
