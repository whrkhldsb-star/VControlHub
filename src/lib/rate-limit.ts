/**
 * Rate limiting helpers.
 *
 * `checkRateLimitAsync` is the one to use: it delegates to the shared rate-limit
 * store, so it limits across instances when REDIS_URL is configured.
 *
 * There is deliberately no synchronous in-memory variant any more: its counters
 * were per process, so N app instances allowed N× the configured budget. All
 * callers use the shared store.
 */

import { isIP } from "node:net";
import { config } from "@/lib/config/env";
import { PEER_ADDRESS_HEADER, peerAddressIsStamped } from "@/lib/http/peer-address";
import { getRateLimitStore } from "@/lib/rate-limit-store";
import { expandIpv6Address } from "@/lib/security/ip-blocklist";

type RateLimitConfig = {
	/** Max requests allowed within the window */
	maxRequests: number;
	/** Window duration in milliseconds */
	windowMs: number;
};

const DEFAULT_CONFIG: RateLimitConfig = {
	maxRequests: 10,
	windowMs: 60 * 1000, // 1 minute
};

export async function checkRateLimitAsync(
	identifier: string,
	config: RateLimitConfig = DEFAULT_CONFIG,
): Promise<{ allowed: boolean; retryAfterMs: number; remaining: number }> {
	const now = Date.now();
	// maxRequests + 1 newest timestamps decide the verdict and the retry delay below; attempts older than those
	// (a client hammering a limit it already hit) need not be kept, counted or fetched again on every check.
	const timestamps = await getRateLimitStore().addAndGetWindow(identifier, now, config.windowMs, config.maxRequests + 1);

	if (timestamps.length > config.maxRequests) {
		// Rejected attempts also occupy the shared window. Leave room for the
		// next request itself, not just for the oldest timestamp to expire.
		const expiresForNextRequest = timestamps[timestamps.length - config.maxRequests] ?? now;
		const retryAfterMs = expiresForNextRequest + config.windowMs - now;
		return { allowed: false, retryAfterMs: Math.max(retryAfterMs, 0), remaining: 0 };
	}

	return { allowed: true, retryAfterMs: 0, remaining: Math.max(config.maxRequests - timestamps.length, 0) };
}

/**
 * Extract the client IP for rate-limit buckets and audit records.
 *
 * Forwarded headers are only trusted when the deployment declares how many
 * proxies sit in front of the app (`TRUSTED_PROXY_HOPS`, default 1 for the
 * shipped Caddy reverse_proxy). Reading the *leftmost* X-Forwarded-For entry
 * (the historical behaviour) is spoofable: a reverse proxy appends the peer
 * address, so the leftmost entry is whatever the client chose to send, letting
 * one attacker rotate a fresh rate-limit bucket per request and disable every
 * IP-scoped limit (share-link password throttling, login throttling) while
 * poisoning audit IPs. Walk `hops` entries from the right instead.
 *
 * With no trusted proxy (`TRUSTED_PROXY_HOPS=0`, the app exposed directly) the
 * key is the connection's own address, which the custom server stamps on every
 * request (`src/lib/http/peer-address.ts`). It used to be "unknown" for every
 * request there: one bucket for the whole site, so anyone who spent the login
 * attempts locked everyone else out for the window.
 *
 * Returns "unknown" when no trusted address is present — callers already treat
 * that as a shared bucket, which is safe (conservative), unlike a spoofed one.
 */
export function getClientIp(request: Request): string {
	const hops = config.http.trustedProxyHops;
	if (hops <= 0) {
		if (!peerAddressIsStamped()) return "unknown";
		return normalizeClientIp(request.headers.get(PEER_ADDRESS_HEADER) ?? "") ?? "unknown";
	}

	if (config.http.trustCloudflareHeader) {
		const cfIp = normalizeClientIp(request.headers.get("cf-connecting-ip") ?? "");
		if (cfIp) return cfIp;
	}

	const forwardedFor = request.headers.get("x-forwarded-for");
	if (forwardedFor) {
		// Select the trusted position before parsing: malformed hops still occupy a slot.
		const entries = forwardedFor.split(",");
		return normalizeClientIp(entries[entries.length - hops] ?? "") ?? "unknown";
	}
	return "unknown";
}

/**
 * Trim, strip a trailing port and bound the length. The value lands in
 * rate-limit store keys and audit rows, so an attacker-supplied header must not
 * be able to inject unbounded or multi-line data.
 */
function normalizeClientIp(raw: string): string | null {
	const candidate = raw.trim();
	if (!candidate || candidate.length > 64 || /[\s%]/.test(candidate)) return null;
	if (isIP(candidate)) return candidate;
	const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(candidate);
	const withPort = bracketed ?? /^([\d.]+):(\d{1,5})$/.exec(candidate);
	if (!withPort || Number(withPort[2] ?? 0) > 65535) return null;
	return isIP(withPort[1]!) === (bracketed ? 6 : 4) ? withPort[1]! : null;
}

/** Login-specific rate limit: 5 attempts per minute per IP */
export const LOGIN_RATE_LIMIT: RateLimitConfig = {
	maxRequests: 5,
	windowMs: 60 * 1000,
};

/** Login-specific rate limit: 20 attempts per 15 minutes per IP (slower brute force) */
export const LOGIN_SLOW_RATE_LIMIT: RateLimitConfig = {
	maxRequests: 20,
	windowMs: 15 * 60 * 1000,
};

// ── Account lockout (per-username) ─────────────────────────────────
// Backed by the shared RateLimitStore (Redis when REDIS_URL is set) so multi-
// instance deploys share lockout counters. All production callers use the
// async variants below.

/**
 * Two counters per account. The client counter (username + source address)
 * locks that address after a few misses, so a stranger who knows a username
 * cannot lock its owner out. The account-wide counter is much larger and only
 * exists to bound distributed guessing across many addresses; when it trips
 * the account is locked for everyone and the audit log says so.
 */
const ACCOUNT_LOCKOUT_MAX_FAILURES = 5; // per client address
const ACCOUNT_WIDE_LOCKOUT_MAX_FAILURES = 25; // across every address
const ACCOUNT_LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const ACCOUNT_FAILURE_RETENTION_MS = 15 * 60 * 1000;

export type LockoutScope = "client" | "account";

function lockoutKey(username: string) {
	return `login:account:${username.trim().slice(0, 64)}`;
}

/**
 * Normalize a client IP into a rate-limit / lockout bucket key.
 *
 * Routed IPv6 hosts typically control an entire /64 subnet and can rotate host
 * bits on every request, so global IPv6 addresses collapse to their canonical
 * /64 prefix for throttling while IPv4-mapped IPv6 addresses unwrap to IPv4.
 * Full raw addresses from `getClientIp` remain untouched for audit logging.
 */
export function rateLimitIpKey(clientIp: string | null | undefined): string {
	const raw = (clientIp?.trim() || "unknown").toLowerCase();
	if (raw === "unknown" || !raw.includes(":")) return raw;
	const parts = expandIpv6Address(raw);
	if (!parts) return raw;
	// IPv4-mapped IPv6 (::ffff:a.b.c.d) → canonical IPv4 dotted quad.
	if (parts.slice(0, 5).every((word) => word === 0) && parts[5] === 0xffff) {
		const high = parts[6]!;
		const low = parts[7]!;
		return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
	}
	// Preserve loopback (::1) distinctly rather than collapsing to 0:0:0:0::/64.
	if (parts.slice(0, 7).every((word) => word === 0) && parts[7] === 1) return "::1";
	return `${parts.slice(0, 4).map((word) => word.toString(16)).join(":")}::/64`;
}

function clientLockoutKey(username: string, clientIp: string | null | undefined) {
	return `login:client:${JSON.stringify([username.trim().slice(0, 64), rateLimitIpKey(clientIp)])}`;
}

async function readLock(key: string) {
	const lockedUntil = (await getRateLimitStore().getLockout(key))?.lockedUntil ?? null;
	return { locked: lockedUntil !== null, lockedUntil };
}

/** When an administrator last lifted the account's sign-in lockouts (see clearAccountLoginLockoutsAsync). */
function unlockMarkerKey(username: string) {
	return `login:unlocked:${username.trim().slice(0, 64)}`;
}

/**
 * A per-address lockout counted before the account was unlocked no longer counts. The store cannot list an
 * account's per-address counters, so an unlock leaves a mark and each counter is lifted when it is next read.
 */
async function liftLockoutsBeforeUnlock(username: string, clientIp: string | null | undefined): Promise<void> {
	const store = getRateLimitStore();
	const unlocked = await store.getLockout(unlockMarkerKey(username));
	if (!unlocked) return;
	const clientKey = clientLockoutKey(username, clientIp);
	const client = await store.getLockout(clientKey);
	if (client && client.lastFailureAt <= unlocked.lastFailureAt) {
		await store.deleteLockouts([clientKey, attemptLockoutKey(clientKey)]);
	}
}

/**
 * Lift an account's sign-in lockouts: what an administrator does for an owner locked out, and part of resetting
 * their password. The account-wide lockout (enough failures from anywhere lock the account for everyone) could
 * only be waited out; it goes at once, with the shared "unknown address" bucket. Lockouts of single addresses
 * are lifted as they are next read (liftLockoutsBeforeUnlock), including the owner's own after a reset.
 */
export async function clearAccountLoginLockoutsAsync(username: string): Promise<void> {
	const store = getRateLimitStore();
	const policy = await loginLockoutPolicy();
	const accountKey = lockoutKey(username);
	const unknownClientKey = clientLockoutKey(username, null);
	await store.deleteLockouts([accountKey, attemptLockoutKey(accountKey), unknownClientKey, attemptLockoutKey(unknownClientKey)]);
	await store.setLockout(
		unlockMarkerKey(username),
		{ failCount: 0, lockedUntil: null, lastFailureAt: Date.now() },
		policy.lockoutMs + ACCOUNT_FAILURE_RETENTION_MS,
	);
}

/** Until when the account is locked for every address; null when it is not (the users page shows it). */
export async function accountWideLockedUntilAsync(username: string): Promise<number | null> {
	const lockedUntil = (await readLock(lockoutKey(username))).lockedUntil;
	return lockedUntil !== null && lockedUntil > Date.now() ? lockedUntil : null;
}

/**
 * Shared-store lockout check (Redis when configured). Locked when either this
 * client's counter or the account-wide counter has tripped.
 */
export async function isAccountLockedAsync(
	username: string,
	clientIp?: string | null,
): Promise<{ locked: boolean; lockedUntil: number | null; scope: LockoutScope | null }> {
	await liftLockoutsBeforeUnlock(username, clientIp);
	const [account, client] = await Promise.all([
		readLock(lockoutKey(username)),
		readLock(clientLockoutKey(username, clientIp)),
	]);
	if (account.locked) return { ...account, scope: "account" };
	if (client.locked) return { ...client, scope: "client" };
	return { locked: false, lockedUntil: null, scope: null };
}

/**
 * Lockout thresholds from the settings (database, then env, then the
 * constants above). Imported lazily so this module stays free of database
 * imports for the request paths that only need `getClientIp`.
 */
async function loginLockoutPolicy(): Promise<{ clientFailures: number; accountFailures: number; lockoutMs: number }> {
	try {
		const { getRuntimeSettingNumbers } = await import("@/lib/runtime-settings/service");
		const values = await getRuntimeSettingNumbers([
			"security.loginLockoutClientFailures",
			"security.loginLockoutAccountFailures",
			"security.loginLockoutMinutes",
		]);
		return {
			clientFailures: values["security.loginLockoutClientFailures"],
			accountFailures: values["security.loginLockoutAccountFailures"],
			lockoutMs: values["security.loginLockoutMinutes"] * 60 * 1000,
		};
	} catch {
		return {
			clientFailures: ACCOUNT_LOCKOUT_MAX_FAILURES,
			accountFailures: ACCOUNT_WIDE_LOCKOUT_MAX_FAILURES,
			lockoutMs: ACCOUNT_LOCKOUT_DURATION_MS,
		};
	}
}

/**
 * Credentials presented outside a sign-in, such as WebDAV's API tokens. Each request costs a token lookup,
 * and the request limit is kept per path so a mounted drive is not throttled while it crawls; a caller that
 * keeps presenting tokens that do not exist could rotate paths for a fresh budget of lookups. Such a client
 * is refused for a while, counted per client address across every path. Without a trusted address
 * ("unknown") nothing is counted: one shared counter would let anyone lock everyone out.
 */
const UNKNOWN_CREDENTIAL_MAX_FAILURES = 60;
const UNKNOWN_CREDENTIAL_LOCK_MS = 5 * 60 * 1000;

function credentialClientKey(scope: string, clientIp: string): string | null {
	const address = rateLimitIpKey(clientIp);
	// This prefix is distinct from every login counter, regardless of submitted names.
	return address && address !== "unknown" ? `credential:${scope}@${address}` : null;
}

/** Whether a client is refused for having presented too many unknown credentials. */
export async function isCredentialClientBlockedAsync(scope: string, clientIp: string): Promise<{ blocked: boolean; retryAfterMs: number }> {
	const key = credentialClientKey(scope, clientIp);
	if (!key) return { blocked: false, retryAfterMs: 0 };
	const lock = await readLock(key);
	return { blocked: lock.locked, retryAfterMs: lock.lockedUntil ? Math.max(0, lock.lockedUntil - Date.now()) : 0 };
}

/** Count a credential that does not exist (not one that exists but may not do what was asked). */
export async function recordUnknownCredentialAsync(scope: string, clientIp: string): Promise<void> {
	const key = credentialClientKey(scope, clientIp);
	if (key) await getRateLimitStore().recordFailures(
		[{ key, maxFailures: UNKNOWN_CREDENTIAL_MAX_FAILURES }], UNKNOWN_CREDENTIAL_LOCK_MS, ACCOUNT_FAILURE_RETENTION_MS,
	);
}

/**
 * Record a failed login against the shared store: the client counter and the
 * account-wide counter both advance. `failCount` is the client's count (what
 * the user sees), `accountFailCount` the total across addresses.
 */
export async function recordLoginFailureAsync(
	username: string,
	clientIp?: string | null,
): Promise<{ locked: boolean; lockedUntil: number | null; scope: LockoutScope | null; failCount: number; accountFailCount: number }> {
	const policy = await loginLockoutPolicy();
	const states = await getRateLimitStore().recordFailures([
		{ key: clientLockoutKey(username, clientIp), maxFailures: policy.clientFailures },
		{ key: lockoutKey(username), maxFailures: policy.accountFailures },
	], policy.lockoutMs, ACCOUNT_FAILURE_RETENTION_MS);
	const client = states[0]!;
	const account = states[1]!;
	const scope: LockoutScope | null = account.lockedUntil ? "account" : client.lockedUntil ? "client" : null;
	return {
		locked: scope !== null,
		lockedUntil: account.lockedUntil ?? client.lockedUntil,
		scope,
		failCount: client.failCount,
		accountFailCount: account.failCount,
	};
}

function attemptLockoutKey(key: string) {
	// Separate from `recordFailures` lockout keys so settling a reserved
	// challenge never double-increments `recordLoginFailureAsync`'s failCount.
	return `login:reservation:${key}`;
}

export type LoginAttemptReservation = {
	ticket: string;
	clientKey: string;
	accountKey: string;
	clientFailures: number;
	accountFailures: number;
	lockoutMs: number;
};

/**
 * Atomically reserve a verification slot against both the per-client and
 * account-wide login lockout budgets before running slow credential checks.
 * Prevents concurrent bursts from slipping past check-then-record lockouts.
 */
export async function reserveLoginAttemptAsync(
	username: string,
	clientIp?: string | null,
): Promise<
	| { reserved: true; reservation: LoginAttemptReservation }
	| { reserved: false; locked: true; lockedUntil: number; scope: LockoutScope }
> {
	const policy = await loginLockoutPolicy();
	const store = getRateLimitStore();
	const ticket = globalThis.crypto.randomUUID();
	const rawClientKey = clientLockoutKey(username, clientIp);
	const rawAccountKey = lockoutKey(username);
	const clientKey = attemptLockoutKey(rawClientKey);
	const accountKey = attemptLockoutKey(rawAccountKey);

	const accountReserved = await store.reserveChallenge(accountKey, ticket, policy.lockoutMs, policy.accountFailures);
	if (!accountReserved) {
		const lock = (await readLock(rawAccountKey)).lockedUntil ?? (await readLock(accountKey)).lockedUntil;
		return {
			reserved: false,
			locked: true,
			lockedUntil: lock ?? Date.now() + policy.lockoutMs,
			scope: "account",
		};
	}

	let clientReserved = false;
	try {
		clientReserved = await store.reserveChallenge(clientKey, ticket, policy.lockoutMs, policy.clientFailures);
	} catch (error) {
		try {
			await store.settleChallenge(accountKey, ticket, false, policy.lockoutMs, policy.accountFailures);
		} catch {
			// Reservation expires automatically.
		}
		throw error;
	}
	if (!clientReserved) {
		try {
			await store.settleChallenge(accountKey, ticket, false, policy.lockoutMs, policy.accountFailures);
		} catch {
			// Reservation expires automatically.
		}
		const lock = (await readLock(rawClientKey)).lockedUntil ?? (await readLock(clientKey)).lockedUntil;
		return {
			reserved: false,
			locked: true,
			lockedUntil: lock ?? Date.now() + policy.lockoutMs,
			scope: "client",
		};
	}

	return {
		reserved: true,
		reservation: {
			ticket,
			clientKey,
			accountKey,
			clientFailures: policy.clientFailures,
			accountFailures: policy.accountFailures,
			lockoutMs: policy.lockoutMs,
		},
	};
}

/**
 * Settle a previously reserved login/2FA attempt: release the slot on success
 * or unexpected error (`failed = false`), or convert it into a counted failure
 * (`failed = true`).
 */
export async function settleLoginAttemptAsync(
	reservation: LoginAttemptReservation,
	failed: boolean,
): Promise<void> {
	const store = getRateLimitStore();
	const settle = async (key: string, limit: number) => {
		try {
			await store.settleChallenge(key, reservation.ticket, failed, reservation.lockoutMs, limit);
		} catch {
			// Best-effort cleanup; reservation expires on its own.
		}
	};
	await Promise.all([
		settle(reservation.clientKey, reservation.clientFailures),
		settle(reservation.accountKey, reservation.accountFailures),
	]);
}

/**
 * Clear lockout on the shared store after a successful login.
 */
export async function clearLoginFailureAsync(username: string, clientIp?: string | null): Promise<void> {
	const accountKey = lockoutKey(username);
	const clientKey = clientLockoutKey(username, clientIp);
	await getRateLimitStore().deleteLockouts([
		accountKey,
		clientKey,
		attemptLockoutKey(accountKey),
		attemptLockoutKey(clientKey),
	]);
}
