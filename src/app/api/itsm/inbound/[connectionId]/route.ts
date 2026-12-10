import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * POST /api/itsm/inbound/[connectionId]
 *
 * Public inbound webhook (signature-verified). No session cookie required.
 * Auth is HMAC via X-VControlHub-Signature / X-Hub-Signature-256 / X-Signature.
 */
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { handleInboundWebhook } from "@/lib/itsm/service";
import { apiCatch } from "@/lib/http/api-error";
import { createLogger } from "@/lib/logging";
import { checkRateLimitAsync, getClientIp, rateLimitIpKey } from "@/lib/rate-limit";
import { getErrorMessage } from "@/lib/http/error-message";
import { readRequestBodyBuffer, RequestBodyTooLargeError } from "@/lib/http/request-body";
import { stripNulDeep } from "@/lib/text/strip-nul";

export const dynamic = "force-dynamic";

const logger = createLogger("itsm-inbound");

/** Cap public webhook body size before JSON parse / HMAC (DoS guard). */
const MAX_INBOUND_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB

/**
 * Ceiling on unverified requests per connection: twenty times the verified budget. Wide enough that no
 * single address (held to GENERAL_WRITE_LIMIT) comes near it.
 */
const PRE_AUTH_CONNECTION_LIMIT = { maxRequests: GENERAL_WRITE_LIMIT.maxRequests * 20, windowMs: GENERAL_WRITE_LIMIT.windowMs };

type RouteContext = { params: Promise<{ connectionId: string }> };

/** The verified sender exceeded the connection's own budget. */
class ConnectionRateLimited extends Error {
	constructor(readonly retryAfterMs: number) {
		super("ITSM inbound connection rate limit exceeded");
	}
}

function tooManyRequests(retryAfterMs: number) {
	return NextResponse.json(
		{ error: apiCopy("apiCopy.rate.limit.exceeded.95a111e3") },
		{ status: 429, headers: { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) } },
	);
}

function pickSignature(headers: Headers): string | null {
	return (
		headers.get("x-vcontrolhub-signature") ||
		headers.get("x-hub-signature-256") ||
		headers.get("x-signature") ||
		headers.get("x-slack-signature") ||
		null
	);
}

export async function POST(request: Request, context: RouteContext) {
	const { connectionId } = await context.params;

	// Async (shared-store) limiter, not the legacy in-memory one. This was the last
	// caller of `checkRateLimit`, and the only unauthenticated endpoint in the app:
	// with REDIS_URL configured every other route limits across instances while this
	// one silently counted per process, so N instances meant N× the intended budget
	// on the one surface an anonymous caller can reach.
	//
	// Before the signature is known, the caller is anonymous and the connection id is not a secret (it is
	// the address shown on the ITSM page). So what an anonymous caller can spend is its own budget:
	//
	// - per source IP, the ordinary write limit;
	// - per connection, only a wide ceiling on unverified traffic (PRE_AUTH_CONNECTION_LIMIT), which bounds
	//   the work a flood from many addresses can cause.
	//
	// The connection's real budget is charged in `onVerified`, after the signature has passed. Charged here
	// as it used to be, one address sending its own 30 requests a minute used up the connection's 30 and
	// every event of the real sender was answered 429.
	const clientIp = getClientIp(request);
	const [preAuthLimit, ipLimit] = await Promise.all([
		checkRateLimitAsync(`itsm-inbound:preauth:${connectionId}`, PRE_AUTH_CONNECTION_LIMIT),
		checkRateLimitAsync(`itsm-inbound:ip:${rateLimitIpKey(clientIp)}`, GENERAL_WRITE_LIMIT),
	]);
	if (!preAuthLimit.allowed || !ipLimit.allowed) {
		return tooManyRequests(Math.max(preAuthLimit.retryAfterMs, ipLimit.retryAfterMs));
	}

	// Stream-read with a hard in-memory cap: `request.text()` buffers the whole
	// body first, so a chunked request without Content-Length would bypass the
	// declared-length check above and allocate unbounded memory.
	let rawBody: Buffer;
	try {
		rawBody = await readRequestBodyBuffer(request, MAX_INBOUND_BODY_BYTES);
	} catch (error) {
		if (error instanceof RequestBodyTooLargeError) {
			return NextResponse.json({ error: apiCopy("apiCopy.request.body.too.large.c49c1143") }, { status: 413 });
		}
		throw error;
	}

	let json: Record<string, unknown> = {};
	try {
		const parsed: unknown = rawBody.length > 0 ? JSON.parse(rawBody.toString("utf8")) : {};
		// A ticket event is an object: `null`, an array or a number crashed the
		// field mapping with a TypeError (500) instead of being refused.
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
		json = stripNulDeep(parsed as Record<string, unknown>);
	} catch {
		return NextResponse.json({ error: apiCopy("apiCopy.invalid.json.body.7ea5df57") }, { status: 400 });
	}

	// System-authored inbound tickets are attributed within the connection's own
	// tenant boundary: a customer connection uses an active member of that team
	// (never the platform administrator, whose identity must not leak into tenant
	// ticket views); platform-level connections (teamId === null) use the earliest
	// active administrator. Resolved only after signature verification (A8-08).
	const resolveSystemUserId = async (teamId: string | null) => {
		if (teamId) {
			const teamUser = await prisma.user.findFirst({
				where: { status: "ACTIVE", teamMembership: { is: { teamId } } },
				select: { id: true },
				orderBy: [{ createdAt: "asc" }, { id: "asc" }],
			});
			return teamUser?.id ?? null;
		}
		const adminRole = await prisma.role.findFirst({ where: { key: "admin" }, select: { id: true } });
		const systemUser =
			(adminRole
				? await prisma.user.findFirst({ where: { status: "ACTIVE", roles: { some: { roleId: adminRole.id } } }, select: { id: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
				: null) ?? (await prisma.user.findFirst({ where: { status: "ACTIVE" }, select: { id: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }));
		return systemUser?.id ?? null;
	};

	try {
		const result = await handleInboundWebhook({
			connectionId,
			rawBody: rawBody.toString("utf8"),
			signatureHeader: pickSignature(request.headers),
			headers: request.headers,
			json,
			resolveSystemUserId,
			onVerified: async () => {
				const limit = await checkRateLimitAsync(`itsm-inbound:conn:${connectionId}`, GENERAL_WRITE_LIMIT);
				if (!limit.allowed) throw new ConnectionRateLimited(limit.retryAfterMs);
			},
		});
		if (result.challenge !== undefined) return NextResponse.json({ challenge: result.challenge });
		return NextResponse.json({
			ok: result.event.status === "ok" || result.event.status === "ignored",
			action: result.action,
			ticketId: result.ticketId,
			eventId: result.event.id,
			status: result.event.status,
		});
	} catch (err) {
		if (err instanceof ConnectionRateLimited) return tooManyRequests(err.retryAfterMs);
		const message = getErrorMessage(err, "Inbound webhook failed");
		logger.warn("inbound rejected", { connectionId, message });
		// Typed AppError (NotFound/Forbidden/Validation) maps status correctly.
		return apiCatch(err);
	}
}
// guardMode: public (signature-verified inbound webhook; no session)
