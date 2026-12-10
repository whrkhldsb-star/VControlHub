import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "@/lib/ssh/sftp-timeout";
import { randomUUID } from "node:crypto";
import { openManagedArchive } from "@/lib/storage/archive-access";
import { openManagedLocalFile, pinLocalArchiveDirectory } from "@/lib/storage/open-local-file";
import { lockStorageFileOverwrite } from "@/lib/storage/file-overwrite-lock";
import path from "node:path";
import { Readable } from "node:stream";
import { guessContentType } from "@/lib/http/mime-types";
import { Client } from "ssh2";
import { z } from "zod";

import { connectSsh, readRemoteFile, statRemoteEntry } from "@/lib/ssh/client";
import {
	archiveStreamResponse,
	buildArchiveHeaders,
	closeSshClientOnStreamEnd,
	safeArchiveName,
	streamLocalTarGz,
	streamRemoteTarGz,
	supportsRemoteTar,
} from "@/lib/storage/archive-stream";
import { buildContentDisposition } from "@/lib/http/content-disposition";
import { nodeStreamToWeb } from "@/lib/http/node-to-web-stream";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import {
	assertShareTargetNotDeleted,
	assertShareStillAt,
	recordShareDownload,
	shareIgnoresCase,
	authorizeShareDownload,
	hashShareToken,
	normalizeSharePath,
	releaseShareQuotaClaim,
	resolveShareToken,
} from "@/lib/share-link/service";
import {
	shareDownloadLimitReached,
	SharePasswordRequiredError,
} from "@/lib/share-link/download-accounting";
import { resolveStoragePathWithinBase } from "@/lib/storage/path-utils";
import { normalizeRemoteTargetPath } from "@/lib/storage/remote-path";
import { assertRemotePathContained } from "@/lib/storage/remote-containment";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";

import { apiError } from "@/lib/http/api-error";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { getClientIp, rateLimitIpKey } from "@/lib/rate-limit";
import { getRateLimitStore } from "@/lib/rate-limit-store";
import { requestedShareRange, type ByteRange } from "@/lib/share-link/byte-range";
import { sharePreviewContentType, sharePreviewKind } from "@/lib/share-link/preview";
import { rateLimitResponse, withRateLimit, type RateLimitConfig } from "@/lib/http/rate-limit-presets";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { getServerLocale, t, type Locale } from "@/lib/i18n/translations";
import { getErrorMessage } from "@/lib/http/error-message";
import { readRequestBodyBuffer } from "@/lib/http/request-body";
import { NextResponse } from "next/server";
import { isRequestHttps } from "@/lib/http/request-https";
import {
	createShareDownloadTicket,
	extendShareViewPass,
	getShareDownloadTicketCookieName,
	getShareViewPassCookieName,
	readShareDownloadTicket,
	readShareViewPass,
	SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS,
} from "@/lib/share-link/download-ticket";
export const dynamic = "force-dynamic";
// guardMode: public

function shareTokenLimit(tokenHash: string): RateLimitConfig {
	return { bucketKey: `share-access:${tokenHash}`, maxRequests: 60, windowMs: 60_000 };
}
/** Wrong passwords one client may try on one share before it has to wait. */
const SHARE_PASSWORD_LIMIT: RateLimitConfig = { maxRequests: 8, windowMs: 15 * 60_000 };
/** Guesses one client may make across every share: made-up tokens count too, so they cannot buy fresh per-share budgets. */
const SHARE_PASSWORD_CLIENT_LIMIT: RateLimitConfig = { maxRequests: 40, windowMs: 15 * 60_000 };
const SHARE_PASSWORD_MAX_BODY_BYTES = 1024;

function readCookie(request: Request, name: string): string | undefined {
	const value = request.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1];
	if (!value) return undefined;
	try {
		return decodeURIComponent(value);
	} catch {
		return undefined;
	}
}

/**
 * Password guesses are throttled per share AND per client. Keyed directly: the
 * previous fake-request trick put `${ip}:share:${token}` into x-forwarded-for,
 * which normalizeClientIp rejects once it exceeds 64 characters (tokens are 48),
 * so every guess for a share landed in one shared "unknown" bucket and eight
 * wrong guesses from anyone locked that share for everybody for 15 minutes.
 *
 * Only a wrong guess is charged (S3-P2-6). Every attempt used to count, the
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

function ticketCookie(request: Request, name: string, value: string, maxAgeSeconds: number) {
	return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${isRequestHttps(request) ? "; Secure" : ""}`;
}

/** A link followed in a browser tab, as opposed to a download, a media element or a script. */
function isDocumentNavigation(request: Request) {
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

/**
 * Exchange a share password for a short-lived, HttpOnly download credential.
 * The subsequent browser navigation remains a normal streaming GET, so large
 * files do not become a Blob in the page's JavaScript heap.
 */
export async function POST(
	request: Request,
	context: { params: Promise<{ token: string }> },
) {
	// The share service words its refusals with the backend copy, which reads its language from here. Without it
	// those were Chinese for every visitor ("访问密码错误" on an English installation).
	const locale = await getServerLocale();
	return withApiCopyLocale(locale, () => authorizeShare(request, context, locale));
}

async function authorizeShare(
	request: Request,
	{ params }: { params: Promise<{ token: string }> },
	locale: Locale,
) {
	const { token } = await params;
	const tokenHash = hashShareToken(token);
	const tokenRateLimit = await withRateLimit(request, shareTokenLimit(tokenHash));
	if (!tokenRateLimit.allowed) return rateLimitResponse(tokenRateLimit.retryAfterMs);
	if (!token || token.length < 10) {
		return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidToken", locale), status: 400 });
	}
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
			// Bound to this password: changing it ends the unlock (S3-5).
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

/** Open the file and, once its size is known, the part of it `select` picks (null: all of it). */
async function openSftpFile(client: Client, remotePath: string, select: (size: number) => ByteRange | "unsatisfiable" | null) {
	return new Promise<{ stream: import("stream").Readable | null; size: number; range: ByteRange | null }>((resolve, reject) => {
		client.sftp((err, sftp) => {
			if (err) return reject(err);
			sftp.open(remotePath, "r", (openError, handle) => {
				if (openError) return reject(openError);
				sftp.fstat(handle, (statErr, stats) => {
					if (statErr || !stats.isFile()) {
						sftp.close(handle, () => {});
						return reject(statErr ?? new Error("Missing share target"));
					}
					const range = select(stats.size);
					if (range === "unsatisfiable") {
						sftp.close(handle, () => {});
						return resolve({ stream: null, size: stats.size, range: null });
					}
					resolve({
						stream: sftp.createReadStream(remotePath, { handle, ...(range ? { start: range.start, end: range.end } : {}) }) as import("stream").Readable,
						size: stats.size,
						range,
					});
				});
			});
		});
	});
}

function fileHeaders(input: { size?: number; fileName: string; inline?: boolean; range?: ByteRange | null; preview?: boolean }) {
	const headers = new Headers();
	// A preview-only link shows a text-like file as plain text (S3-4): a shared .html is its source, never a page.
	const contentType = (input.preview ? sharePreviewContentType(input.fileName) : null) ?? guessContentType(input.fileName);
	headers.set("content-type", contentType);
	if (input.size !== undefined) {
		headers.set("accept-ranges", "bytes");
		if (input.range) {
			headers.set("content-length", String(input.range.end - input.range.start + 1));
			headers.set("content-range", `bytes ${input.range.start}-${input.range.end}/${input.size}`);
		} else headers.set("content-length", String(input.size));
	}
	headers.set("cache-control", "private, no-store");
	// Never execute shared HTML/SVG/other active documents on the application's origin.
	const safeInline = input.inline && /^(?:image\/(?:png|jpeg|gif|webp|avif)|audio\/[\w.+-]+|video\/[\w.+-]+|text\/plain|application\/pdf)$/.test(contentType.split(';')[0]!.trim());
	headers.set("x-content-type-options", "nosniff");
	// Same rule as storage/streaming.ts (A4-24): `default-src 'none'` blanks a
	// directly opened image/video (the MediaDocument's own fetch is blocked), and a
	// sandboxed document blocks the browser's PDF viewer. Inline media keeps the
	// bare sandbox; a PDF keeps only the framing rule; everything else stays locked.
	const inlinePdf = safeInline && /^application\/pdf\b/i.test(contentType);
	headers.set(
		"content-security-policy",
		!safeInline ? "sandbox; default-src 'none'; frame-ancestors 'none'" : inlinePdf ? "frame-ancestors 'none'" : "sandbox; frame-ancestors 'none'",
	);
	headers.set("referrer-policy", "no-referrer");
	headers.set("content-disposition", buildContentDisposition(safeInline ? "inline" : "attachment", input.fileName));
	return headers;
}

function fileResponse(stream: import("stream").Readable, input: { size: number; fileName: string; inline?: boolean; range?: ByteRange | null; preview?: boolean }, idleTimeoutMs?: number) {
	return new Response(nodeStreamToWeb(stream, idleTimeoutMs), { status: input.range ? 206 : 200, headers: fileHeaders(input) });
}

function rangeNotSatisfiable(size: number) {
	return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, "accept-ranges": "bytes", "cache-control": "private, no-store" } });
}

/**
 * Public share-link file access.
 * No authentication required — the share token itself is the credential.
 */
export async function GET(
	request: Request,
	context: { params: Promise<{ token: string }> },
) {
	return serveShare(request, context, false);
}

/**
 * Headers only. Without this export Next answers HEAD with the GET handler:
 * a download manager's or link checker's HEAD counted (and logged) a
 * download and opened the file, so a one-download link was used up before
 * the real download started.
 */
export async function HEAD(
	request: Request,
	context: { params: Promise<{ token: string }> },
) {
	return serveShare(request, context, true);
}

async function serveShare(
	request: Request,
	context: { params: Promise<{ token: string }> },
	head: boolean,
) {
	// As in POST: the language of the share service's refusals.
	const locale = await getServerLocale();
	return withApiCopyLocale(locale, () => serveShareIn(request, context, head, locale));
}

async function serveShareIn(
	request: Request,
	{ params }: { params: Promise<{ token: string }> },
	head: boolean,
	locale: Locale,
) {
	const { token } = await params;
	const tokenHash = hashShareToken(token);
	const tokenRateLimit = await withRateLimit(request, shareTokenLimit(tokenHash));
	if (!tokenRateLimit.allowed) return rateLimitResponse(tokenRateLimit.retryAfterMs);
	const clientIp = getClientIp(request);

	if (!token || token.length < 10) {
		return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidToken", locale), status: 400 });
	}

	let share: Awaited<ReturnType<typeof resolveShareToken>>;
	// Password travels in the x-share-password header, or (for browsers) the
	// HttpOnly download-ticket cookie minted by the POST gate. It is NEVER read
	// from the query string: a `?password=` secret leaks into proxy/access logs,
	// the Referer header, and browser history. Programmatic callers use the
	// header; the UI uses the POST→cookie flow (share-password-gate.tsx).
	const password = request.headers.get("x-share-password")?.trim() || undefined;
	const ticket = readCookie(request, getShareDownloadTicketCookieName());
	const ticketGrant = ticket ? readShareDownloadTicket(ticket, tokenHash) : null;
	const authorizedShareId = ticketGrant?.shareId ?? null;
	// What this browser was already counted for (S3-P2-7): the signed pass a counted download hands out.
	const viewPass = readShareViewPass(readCookie(request, getShareViewPassCookieName()), tokenHash);
	const userAgent = request.headers.get("user-agent") ?? undefined;
	// A preview-only link is opened for an inline look (S3-4); every other request on it stays refused.
	const inlineRequested = new URL(request.url).searchParams.get("inline") === "1";
	let attempt: Awaited<ReturnType<typeof reserveSharePasswordAttempt>> | undefined;
	try {
		if (password) {
			attempt = await reserveSharePasswordAttempt(clientIp, tokenHash);
			if (!attempt.allowed) return rateLimitResponse(attempt.retryAfterMs);
		}
		share = await resolveShareToken(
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
	} catch (err) {
		if (attempt?.allowed) await attempt.settle(isFailedPasswordGuess(err));
		const locked = err instanceof SharePasswordRequiredError;
		// The unlock ran out (or was never made) and a link was followed in a tab: the share page asks for the
		// password again. It used to show this error as raw JSON (S3-P2-6).
		if (locked && !head && isDocumentNavigation(request)) {
			return new Response(null, { status: 303, headers: { location: `/share/${encodeURIComponent(token)}?relock=1`, "cache-control": "no-store" } });
		}
		const message = getErrorMessage(err, t("apiShareToken.invalidToken", locale));
		const refused = apiError({ code: err instanceof ForbiddenError ? "FORBIDDEN" : "NOT_FOUND", message, status: err instanceof ForbiddenError ? 403 : 404 });
		// For the page's own check before a download: ask for the password, do not show an error.
		if (locked) refused.headers.set("x-share-locked", "1");
		return refused;
	}

	let release: (() => Promise<void>) | undefined;
	let receipt: string | undefined;
	let response: Response | undefined;
	const limitReached = () => apiError({ code: "NOT_FOUND", message: t("backend.shareLink.maxDownloadsExceeded", locale), status: 404 });
	try {
		const target = shareRequestTarget(share, request, locale);
		if (target instanceof Response) return target;
		// A preview-only link serves a file the browser shows without running anything from it, inline, and
		// nothing else: no archive, no attachment, no other type (lib/share-link/preview.ts).
		const previewOnly = share.permissionLevel === "preview";
		if (previewOnly && (target.wantsArchive || !target.inline || !sharePreviewKind(target.targetPath.split("/").pop() || share.name || target.targetPath))) {
			return apiError({ code: "FORBIDDEN", message: t("backend.shareLink.previewOnly", locale), status: 403 });
		}
		const passCovers = viewPass?.covers(share.id, target.targetPath) ?? false;
		// Only a client that proves it was counted for this very file may read it once the limit is reached,
		// and the proof is the signed pass. A Range header is not one: `Range: bytes=1-` used to be let through
		// here and then matched against the access log by address and browser name alone, so for six hours
		// after one counted download anyone behind the same address (or anyone repeating the request) read
		// the rest of the file as often as they liked, whatever maxDownloads said (FR2-P2-3).
		if (!passCovers && shareDownloadLimitReached(share)) return limitReached();
		release = await lockStorageFileOverwrite(share.storageNodeId, share.path);
		await assertShareStillAt(share.id, share.storageNodeId, share.path);
		response = await openShareResponse(share, request, head, locale, { ...target, preview: previewOnly });
		// A look at a preview-only link is not a download: it is neither counted nor given a download pass.
		if (!head && response.ok && !previewOnly) {
			request.signal.throwIfAborted();
			// One download is counted once (S3-P2-7). A video played in the page arrives as dozens of range
			// requests, and "Open file" followed by "Download" as two: each used to count, so one viewing used
			// up a link limited to a few downloads. Not counted again: a file this browser was already counted
			// for. Its pass names the file and is signed for this link, so nothing else stands in for it; a
			// client that keeps no cookies is counted for each request it makes, wherever in the file it
			// starts (FR2-P2-3).
			if (!passCovers) {
				if (shareDownloadLimitReached(share)) {
					await response.body?.cancel().catch(() => {});
					return limitReached();
				}
				receipt = randomUUID();
				await recordShareDownload(share, receipt, clientIp ?? undefined, userAgent);
			}
		}
		const unlock = release;
		release = undefined;
		await unlock();
		if (receipt) request.signal.throwIfAborted();
		if (response.ok) {
			// Each use renews the unlock: it runs out after half an hour without one.
			if (authorizedShareId === share.id) {
				response.headers.append("set-cookie", ticketCookie(request, getShareDownloadTicketCookieName(),
					createShareDownloadTicket({ shareId: share.id, tokenHash, passwordHash: share.passwordHash }), SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS));
			}
			if (receipt) {
				const pass = extendShareViewPass(viewPass, { shareId: share.id, tokenHash, path: target.targetPath });
				response.headers.append("set-cookie", ticketCookie(request, getShareViewPassCookieName(), pass.value, pass.maxAgeSeconds));
			}
		}
		return response;
	} catch {
		await response?.body?.cancel().catch(() => {});
		if (receipt) await releaseShareQuotaClaim(share.id, receipt);
		return apiError({ code: "NOT_FOUND", message: t("apiShareToken.invalidToken", locale), status: 404 });
	} finally { await release?.(); }
}

function shareRequestTarget(share: Awaited<ReturnType<typeof resolveShareToken>>, request: Request, locale: Locale) {
	const node = share.storageNode;
	const ignoreCase = shareIgnoresCase(node);
	let targetPath = share.path;
	let query: { path?: string; archive: boolean; inline: boolean };
	try {
		query = parseSearchParams(
			request,
			z.object({
				path: z.string().regex(/\S/).optional(),
				archive: z
					.string()
					.optional()
					.transform((value) => value === "1"),
				inline: z
					.string()
					.optional()
					.transform((value) => value === "1"),
			}),
		);
	} catch (err) {
		// A malformed query ("?path=", "?path=a&path=b") escaped as a 500 after the download had been counted: a
		// one-time link was used up by it. It is a 400, and the claim is given back.
		if (!(err instanceof ValidationError)) throw err;
		return apiError({ code: "VALIDATION_FAILED", message: err.message, status: 400 });
	}
	const { path: childPath, archive, inline } = query;
	const wantsArchive = archive;
	if (wantsArchive && share.entryType !== "DIRECTORY") {
		return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.notPackagable", locale), status: 400 });
	}
	if (share.entryType === "DIRECTORY") {
		if (wantsArchive) {
			targetPath = share.path;
		} else {
			if (!childPath) return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.directoryNeedsChild", locale), status: 400 });
			try {
				targetPath = normalizeSharePath(childPath);
			} catch {
				return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidPath", locale), status: 400 });
			}
			const rootParts = share.path.split("/");
			const childParts = targetPath.split("/");
			const inShare = rootParts.every((part, index) => ignoreCase
				? part.toLowerCase() === childParts[index]?.toLowerCase()
				: part === childParts[index]);
			if (!inShare) {
				return apiError({ code: "FORBIDDEN", message: t("apiShareToken.outOfRange", locale), status: 403 });
			}
			// Keep the granted root's spelling even if a Windows directory enables per-folder case sensitivity.
			targetPath = [...rootParts, ...childParts.slice(rootParts.length)].join("/");
		}
	} else if (share.entryType !== "FILE") {
		return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.notDownloadable", locale), status: 400 });
	}
	return { targetPath, wantsArchive, inline, ignoreCase };
}

async function openShareResponse(share: Awaited<ReturnType<typeof resolveShareToken>>, request: Request, head: boolean, locale: Locale,
	{ targetPath, wantsArchive, inline, ignoreCase, preview = false }: Exclude<ReturnType<typeof shareRequestTarget>, Response> & { preview?: boolean }) {
	const node = share.storageNode;
	try {
		await assertShareTargetNotDeleted(share.storageNodeId, targetPath, node.driver, ignoreCase);
	} catch {
		return apiError({ code: "NOT_FOUND", message: t("apiShareToken.invalidToken", locale), status: 404 });
	}

	if (wantsArchive && node.driver === "SFTP" && !supportsRemoteTar(node)) {
		return apiError({ code: "VALIDATION_FAILED", message: t("backend.storage.archiveNeedsLinuxSsh", locale), status: 400 });
	}
	const fileName = targetPath.split("/").pop() || share.name || targetPath;
	const headResponse = (size?: number) => new Response(null, { headers: wantsArchive
		? buildArchiveHeaders(safeArchiveName(share.name || fileName)) : fileHeaders({ fileName, size, inline, preview }) });

	if (node.driver === "WEBDAV" || node.driver === "AGENT") {
		if (wantsArchive) return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.unsupportedDriver", locale), status: 400 });
		try {
			if (head) {
				const { createRemoteStorageClient } = await import("@/lib/storage/agent-file-client");
				const entry = await createRemoteStorageClient({ ...node, expectedRoot: share.agentRootIdentity ?? undefined }).stat(targetPath, true);
				if (!entry || entry.isDirectory) throw new Error("Missing share target");
				return headResponse(entry.size);
			}
			const { streamStorageFile } = await import("@/lib/storage/file-content");
			const remoteNode = { ...node, expectedRoot: share.agentRootIdentity ?? undefined };
			let range: ByteRange | null = null;
			if (request.headers.has("range")) {
				// The range is sent on to the node, so the size has to be known first.
				const { createRemoteStorageClient } = await import("@/lib/storage/agent-file-client");
				const entry = await createRemoteStorageClient(remoteNode).stat(targetPath, true);
				if (!entry || entry.isDirectory) throw new Error("Missing share target");
				const selected = requestedShareRange(request, entry.size);
				if (selected === "unsatisfiable") return rangeNotSatisfiable(entry.size);
				range = selected;
			}
			const opened = range ? await streamStorageFile(remoteNode, targetPath, range) : await streamStorageFile(remoteNode, targetPath);
			const stream = opened.stream as Readable;
			stream.once("close", opened.close);
			stream.once("error", opened.close);
			return fileResponse(stream, { size: opened.size, fileName, inline, range, preview });
		} catch {
			return apiError({ code: "NOT_FOUND", message: t("apiShareToken.remoteNotFound", locale), status: 404 });
		}
	}

	if (node.driver === "LOCAL") {
		const resolved = resolveStoragePathWithinBase(node.basePath, targetPath);
		if (!resolved.ok) {
			return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidPath", locale), status: 400 });
		}
		const absolutePath = resolved.path;
		try {
			if (wantsArchive) {
				if (head) {
					const pinned = await pinLocalArchiveDirectory(node.basePath, targetPath);
					await pinned.close();
					return headResponse();
				}
				const stream = await openManagedArchive({
					storageNodeId: node.id,
					caseInsensitive: ignoreCase,
					relativePath: targetPath,
					signal: request.signal,
					open: async excluded => {
						const pinned = await pinLocalArchiveDirectory(node.basePath, targetPath);
						try {
							return streamLocalTarGz(pinned.cwd ?? absolutePath, path.basename(absolutePath), excluded, pinned);
						} catch (error) {
							await pinned.close();
							throw error;
						}
					},
				});
				return archiveStreamResponse(stream, safeArchiveName(share.name || path.basename(absolutePath)));
			}
			const handle = await openManagedLocalFile(node.basePath, targetPath);
			try {
				const { size } = await handle.stat();
				if (head) { await handle.close(); return headResponse(size); }
				const range = requestedShareRange(request, size);
				if (range === "unsatisfiable") { await handle.close(); return rangeNotSatisfiable(size); }
				return fileResponse(handle.createReadStream(range ?? undefined), { size, fileName, inline, range, preview });
			} catch (error) { await handle.close(); throw error; }
		} catch {
			return apiError({ code: "NOT_FOUND", message: t("apiShareToken.localNotFound", locale), status: 404 });
		}
	}

	if (node.driver === "SFTP") {
		let remotePath: string;
		try {
			remotePath = normalizeRemoteTargetPath(node.basePath, targetPath);
		} catch {
			return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidPath", locale), status: 400 });
		}
		let credentials: ReturnType<typeof resolveStorageSshCredentials>;
		try {
			credentials = resolveStorageSshCredentials(node);
		} catch (err) {
			return apiError({ code: "VALIDATION_FAILED", message: getErrorMessage(err, t("apiShareToken.missingRemoteCredentials", locale)), status: 400 });
		}
		let client: Client | null = null;
		try {
			const agentOnly = Boolean(
				credentials.agentServerId && !credentials.privateKey && !credentials.password,
			);
			if (agentOnly) {
				if (wantsArchive) {
					return apiError({
						code: "VALIDATION_FAILED",
						message: t("apiShareToken.agentArchiveNeedsDirect", locale),
						status: 400,
					});
				}
				try {
					remotePath = await assertRemotePathContained(credentials, node.basePath, remotePath);
					if (head) {
						const entry = await statRemoteEntry({ ...credentials, remotePath });
						if (entry.type !== "file") throw new Error("Missing share target");
						return headResponse(entry.size);
					}
					const buffer = await readRemoteFile({ ...credentials, remotePath });
					const range = requestedShareRange(request, buffer.length);
					if (range === "unsatisfiable") return rangeNotSatisfiable(buffer.length);
					return fileResponse(Readable.from(range ? buffer.subarray(range.start, range.end + 1) : buffer), { size: buffer.length, fileName, inline: inline && !wantsArchive, range, preview });
				} catch {
					return apiError({
						code: "VALIDATION_FAILED",
						message: t("apiShareToken.agentFileNeedsDirect", locale),
						status: 400,
					});
				}
			}
			client = await connectSsh({
				host: credentials.host,
				pinCustomerHost: credentials.pinCustomerHost,
				port: credentials.port,
				username: credentials.username,
				hostKeySha256: credentials.hostKeySha256,
				// Fail closed on unpinned SFTP nodes, matching the terminal and
				// command channels — this path sends the stored credential.
				enforceHostKeyPin: true,
				agentServerId: credentials.agentServerId,
				privateKey: credentials.privateKey,
				passphrase: credentials.passphrase,
				password: credentials.password,
				readyTimeout: 15000,
				timeout: 10000,
			});
			remotePath = await assertRemotePathContained(credentials, node.basePath, remotePath, client);
			if (head) {
				const entry = await statRemoteEntry({ ...credentials, remotePath });
				if (entry.type !== (wantsArchive ? "directory" : "file")) throw new Error("Missing share target");
				return headResponse(entry.size);
			}
			if (wantsArchive) {
				const archiveClient = client;
				const stream = await openManagedArchive({
					storageNodeId: node.id,
					relativePath: targetPath,
					signal: request.signal,
					open: (excluded) => streamRemoteTarGz(archiveClient, node, remotePath, excluded, request.signal),
				});
				const response = archiveStreamResponse(stream, safeArchiveName(share.name || fileName));
				closeSshClientOnStreamEnd(stream, client);
				client = null;
				return response;
			}
			const { stream, size, range } = await openSftpFile(client, remotePath, (fileSize) => requestedShareRange(request, fileSize));
			if (!stream) return rangeNotSatisfiable(size);
			const response = fileResponse(stream, { size, fileName, inline, range, preview }, SFTP_TRANSFER_IDLE_TIMEOUT_MS);
			closeSshClientOnStreamEnd(stream, client);
			client = null;
			return response;
		} catch (error) {
			if (error instanceof ValidationError) return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidPath", locale), status: 400 });
			return apiError({ code: "NOT_FOUND", message: t("apiShareToken.remoteNotFound", locale), status: 404 });
		} finally {
			client?.end();
		}
	}

	return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.unsupportedDriver", locale), status: 400 });
}
