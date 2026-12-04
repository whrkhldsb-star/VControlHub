/**
 * TR-009 55c: Media resumable upload — service.
 *
 * Manages MediaUploadSession lifecycle: init / get / append chunk /
 * complete / cancel / sweep expired. Chunks live in
 * uploadTmpDir()/<sessionId>/chunk-N (see @/lib/runtime/work-dirs).
 *
 * Image processing (sharp / thumbnail / webp / avif + ImageUpload row
 * creation) is the API route's job — this service exposes
 * `assembleMediaUploadChunks()` to give the route the assembled Buffer,
 * and `completeMediaUploadSession()` to flip status to COMPLETED.
 */
import * as crypto from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { UPLOAD_DISK_RESERVE_BYTES, freeBytesOn, readStorageUploadMaxBytes, requiredUploadHeadroom } from "./limits";
import {
	access,
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import * as path from "node:path";

import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { logError } from "@/lib/logging";
import { uploadTmpDir } from "@/lib/runtime/work-dirs";
import { getStorageFileNode } from "@/lib/storage/file-content";
import { captureUploadTarget, type UploadTarget } from "@/lib/storage/upload-target";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { isImageLinkableStorageDriver } from "@/lib/image-bed/linkable-drivers";
import { t } from "@/lib/i18n/service-translations";

import {
	DEFAULT_CHUNK_SIZE,
	DEFAULT_SESSION_TTL_MS,
	MAX_IMAGE_UPLOAD_BYTES,
	type InitMediaUploadInput,
	type MediaUploadSessionView,
} from "./types";

class MediaUploadError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
		this.name = "MediaUploadError";
	}
}

function sessionDir(sessionId: string): string {
	return path.join(uploadTmpDir(), sessionId);
}

function chunkPath(sessionId: string, index: number): string {
	return path.join(sessionDir(sessionId), `chunk-${index}`);
}

// A session from before immutable chunks uses chunk-N until that index is retransmitted.
type ChunkRef = { version: string; sha256: string };
function chunkVersions(metadata: Prisma.JsonValue | null): Record<string, ChunkRef> {
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || !metadata.chunkVersions) return {};
	const refs = metadata.chunkVersions;
	if (typeof refs !== "object" || Array.isArray(refs)) throw new MediaUploadError("chunk_invalid", "Invalid chunk manifest");
	for (const ref of Object.values(refs)) {
		if (!ref || typeof ref !== "object" || Array.isArray(ref) || typeof ref.version !== "string" ||
			!/^[-0-9a-f]{36}$/.test(ref.version) || typeof ref.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(ref.sha256)) {
			throw new MediaUploadError("chunk_invalid", "Invalid chunk reference");
		}
	}
	return refs as Record<string, ChunkRef>;
}

function storedChunkPath(sessionId: string, index: number, ref?: ChunkRef) {
	return chunkPath(sessionId, index) + (ref ? "." + ref.version : "");
}

function ttlExpiry(ttlMs: number): Date {
	return new Date(Date.now() + ttlMs);
}

/**
 * Refuse a write of `bytes` to the upload temp volume that would eat into the reserve. Admission
 * (initMediaUploadSession) judges one upload against the free space of that moment: several admitted together, or a
 * disk that filled since, wrote on until the volume was full — the one the database and the logs usually share.
 */
export async function assertUploadDiskReserve(bytes: number): Promise<void> {
	const freeBytes = await freeBytesOn(uploadTmpDir());
	if (freeBytes !== null && freeBytes < bytes + outstandingAssemblyBytes + UPLOAD_DISK_RESERVE_BYTES) {
		throw new MediaUploadError(
			"insufficient_storage",
			`Not enough free disk space to continue this upload (${freeBytes} bytes free)`,
		);
	}
}

// The process has one upload temp volume. Record the claim before yielding to statfs;
// a concurrent admission includes our entire claim even while its sample is in flight.
let outstandingAssemblyBytes = 0;
export async function reserveUploadAssembly(bytes: number) {
	outstandingAssemblyBytes += bytes;
	const required = UPLOAD_DISK_RESERVE_BYTES + outstandingAssemblyBytes;
	let released = false;
	const release = () => { if (!released) { released = true; outstandingAssemblyBytes -= bytes; } };
	try {
		const free = await freeBytesOn(uploadTmpDir());
		if (free === null || free < required) throw new MediaUploadError("insufficient_storage", t("backend.downloads.relayDiskInsufficient"));
		return release;
	} catch (error) { release(); throw error; }
}

function assertSessionAcceptsChunks(row: { status: string; expiresAt: Date }): void {
	if (row.status === "COMPLETED") {
		throw new MediaUploadError("session_completed", "Session already completed, cannot append");
	}
	if (row.status === "FINALIZING") {
		throw new MediaUploadError("session_not_active", "Session is being finalized");
	}
	if (row.status === "CANCELLED" || row.status === "FAILED") {
		throw new MediaUploadError(`session_${row.status.toLowerCase()}`, `Session already ${row.status}`);
	}
	if (row.expiresAt.getTime() <= Date.now()) {
		throw new MediaUploadError("session_expired", "Session has expired");
	}
}

/** Convert a Prisma row to the public view shape, computing missingChunks. */
function toView(row: {
	id: string;
	filename: string;
	mimeType: string;
	totalSize: bigint;
	chunkSize: number;
	totalChunks: number;
	receivedChunks: number[];
	storageNodeId: string | null;
	relativePath: string | null;
	status: string;
	resultImageId: string | null;
	checksum: string | null;
	errorMessage: string | null;
	recoveryRequired?: boolean;
	expiresAt: Date;
	completedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}): MediaUploadSessionView {
	const received = [...row.receivedChunks].sort((a, b) => a - b);
	const receivedSet = new Set(received);
	const missing: number[] = [];
	for (let i = 0; i < row.totalChunks; i++) {
		if (!receivedSet.has(i)) missing.push(i);
	}
	return {
		id: row.id,
		filename: row.filename,
		mimeType: row.mimeType,
		totalSize: Number(row.totalSize),
		chunkSize: row.chunkSize,
		totalChunks: row.totalChunks,
		receivedChunks: received,
		missingChunks: missing,
		storageNodeId: row.storageNodeId,
		relativePath: row.relativePath,
		status: row.status as MediaUploadSessionView["status"],
		resultImageId: row.resultImageId,
		checksum: row.checksum,
		errorMessage: row.errorMessage,
		recoveryRequired: row.recoveryRequired ?? false,
		completedAt: row.completedAt ? row.completedAt.toISOString() : null,
		expiresAt: row.expiresAt.toISOString(),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

/** Initialise a new upload session. */
export async function initMediaUploadSession(
	input: InitMediaUploadInput,
): Promise<MediaUploadSessionView> {
	const chunkSize = input.chunkSize ?? DEFAULT_CHUNK_SIZE;
	const maxBytes = await readStorageUploadMaxBytes();
	if (input.totalSize > maxBytes) {
		throw new MediaUploadError(
			"total_size_too_large",
			`totalSize ${input.totalSize} exceeds limit ${maxBytes}`,
		);
	}
	// Admission: refuse an upload the temp volume cannot hold instead of
	// failing it hours later with ENOSPC (and filling the disk on the way).
	await mkdir(uploadTmpDir(), { recursive: true, mode: 0o700 }).catch(() => undefined);
	const freeBytes = await freeBytesOn(uploadTmpDir());
	if (freeBytes !== null && freeBytes < requiredUploadHeadroom(input.totalSize)) {
		throw new MediaUploadError(
			"insufficient_storage",
			`Not enough free disk space for this upload (${freeBytes} bytes free)`,
		);
	}
	const totalChunks = Math.max(1, Math.ceil(input.totalSize / chunkSize));
	const expiresAt = ttlExpiry(input.ttlMs ?? DEFAULT_SESSION_TTL_MS);

	let storageTarget: UploadTarget | undefined;
	let effectiveTeamId = input.session?.currentTeamId ?? null;
	if (input.storageNodeId) {
		if (!input.session) {
			throw new MediaUploadError(
				"storage_acl_required",
				"storageNodeId requires an authenticated session for ACL checks",
			);
		}
		if (prisma.storageNode?.findFirst) {
			const linkedNode = await prisma.storageNode.findFirst({
				where: { id: input.storageNodeId, ...activeCustomerTeamWhere(input.session) },
				select: { id: true, teamId: true, driver: true },
			});
			if (!linkedNode) {
				throw new MediaUploadError("storage_access_denied", storageAccessDeniedCopy("no_access"));
			}
			// The image completion route keeps its storage copy on LOCAL/SFTP only. Refused there, the whole file
			// had already been sent in chunks; refuse before the first one.
			if (input.imageDestination && !isImageLinkableStorageDriver(linkedNode.driver)) {
				throw new MediaUploadError("storage_upload_not_supported", t("backend.storage.uploadNotSupported"));
			}
			effectiveTeamId = linkedNode.teamId ?? effectiveTeamId;
		}
		const access = await assertStorageAccess({
			session: input.session,
			storageNodeId: input.storageNodeId,
			relativePath: input.relativePath ?? "",
			operation: "write",
			writeBytes: input.totalSize,
		});
		if (!access.allowed) {
			throw new MediaUploadError(
				"storage_access_denied",
				storageAccessDeniedCopy(access.reason),
			);
		}
		// No FileEntry yet — release any quota advisory lock immediately.
		if (access.releaseQuotaGuard) {
			await access.releaseQuotaGuard().catch(() => undefined);
		}
		if (input.relativePath && !input.imageDestination) {
			const node = await getStorageFileNode(input.storageNodeId, input.session);
			if (!node) throw new MediaUploadError("storage_access_denied", storageAccessDeniedCopy("no_access"));
			storageTarget = await captureUploadTarget(node, input.relativePath, true);
		}
	}

	const row = await prisma.mediaUploadSession.create({
		data: {
			userId: input.userId,
			teamId: effectiveTeamId,
			teamBound: true,
			...(storageTarget && { recoveryMetadata: { storageTarget } }),
			filename: input.filename,
			mimeType: input.mimeType,
			totalSize: BigInt(input.totalSize),
			chunkSize,
			totalChunks,
			receivedChunks: [],
			storageNodeId: input.storageNodeId ?? null,
			relativePath: input.relativePath ?? null,
			status: "PENDING",
			expiresAt,
		},
	});

	// Create temp dir eagerly so the first chunk can be appended without
	// an extra round trip. Best-effort: failure to mkdir does not block
	// the session — append will retry.
	await mkdir(sessionDir(row.id), { recursive: true }).catch((err) => {
		logError("media-upload:mkdir-failed", err);
	});

	return toView(row);
}

/** Fetch a session, scoped to the user. Returns null if not found. */
export async function getMediaUploadSession(
	sessionId: string,
	userId: string,
	teamId: string | null = null,
	allowAllCustomers = false,
): Promise<MediaUploadSessionView | null> {
	const row = await prisma.mediaUploadSession.findFirst({
		where: { id: sessionId, userId, ...(allowAllCustomers ? {} : { teamId }), teamBound: true },
	});
	if (!row) return null;
	if ((row.status === "PENDING" || row.status === "UPLOADING") && row.receivedChunks.length > 0) {
		const refs = chunkVersions(row.recoveryMetadata ?? null);
		const present: number[] = [];
		for (const idx of row.receivedChunks) {
			try {
				await access(storedChunkPath(row.id, idx, refs[String(idx)]));
				present.push(idx);
			} catch {
				// Staged chunk file was lost (e.g. tmp volume wiped); force re-upload on resume.
			}
		}
		if (present.length !== row.receivedChunks.length) {
			if (prisma.mediaUploadSession?.updateMany) {
				await prisma.mediaUploadSession.updateMany({
					where: { id: row.id, status: row.status, updatedAt: row.updatedAt },
					data: { receivedChunks: present },
				}).catch(() => undefined);
			}
			return toView({ ...row, receivedChunks: present });
		}
	}
	return toView(row);
}

/** Append a chunk. Idempotent on (sessionId, index) — re-uploading the
 *  same index overwrites. Auto-transitions PENDING → UPLOADING on first
 *  chunk. */
export async function appendMediaUploadChunk(params: {
	teamId?: string | null;
	allowAllCustomers?: boolean;
	sessionId: string;
	userId: string;
	index: number;
	size: number;
	buffer: Buffer;
}): Promise<MediaUploadSessionView> {
	const { sessionId, userId, teamId = null, allowAllCustomers = false, index, size, buffer } = params;
	if (!Number.isInteger(index) || index < 0) {
		throw new MediaUploadError("chunk_index_invalid", "index cannot be negative");
	}
	if (buffer.byteLength !== size) {
		throw new MediaUploadError(
			"chunk_size_mismatch",
			`chunk size ${buffer.byteLength} does not match declared ${size}`,
		);
	}

	const existing = await prisma.mediaUploadSession.findFirst({
		where: { id: sessionId, userId, ...(allowAllCustomers ? {} : { teamId }), teamBound: true },
	});
	if (!existing) {
		throw new MediaUploadError("session_not_found", "Upload session not found");
	}
	assertSessionAcceptsChunks(existing);
	const owner = { id: sessionId, userId, teamBound: true, teamId: existing.teamId };
	if (index >= existing.totalChunks) {
		throw new MediaUploadError(
			"chunk_index_out_of_range",
			`index ${index} exceeds totalChunks ${existing.totalChunks}`,
		);
	}

	// Enforce per-index expected length so a client cannot pad/truncate mid-file
	// chunks (declared size already matches buffer; still must match session plan).
	const totalSizeNum = Number(existing.totalSize);
	const isLastChunk = index === existing.totalChunks - 1;
	const expectedLen = isLastChunk
		? totalSizeNum - existing.chunkSize * (existing.totalChunks - 1)
		: existing.chunkSize;
	if (size !== expectedLen) {
		throw new MediaUploadError(
			"chunk_size_unexpected",
			`chunk index ${index} expected ${expectedLen} bytes, got declared ${size}`,
		);
	}

	await mkdir(sessionDir(sessionId), { recursive: true, mode: 0o700 });
	await assertUploadDiskReserve(size);
	const ref = { version: crypto.randomUUID(), sha256: crypto.createHash("sha256").update(buffer).digest("hex") };
	const staged = storedChunkPath(sessionId, index, ref);
	await writeFile(staged, buffer, { flag: "wx", mode: 0o600 });
	let oldPath: string | undefined;
	let commitPending = false;
	try {
		const result = await prisma.$transaction(async (tx) => {
			await tx.$queryRaw`
				SELECT id FROM media_upload_sessions
				WHERE id = ${sessionId} AND "userId" = ${userId} AND "teamBound" AND "teamId" IS NOT DISTINCT FROM ${owner.teamId}
				FOR UPDATE
			`;
			const snapshot = await tx.mediaUploadSession.findFirst({ where: owner });
			if (!snapshot) throw new MediaUploadError("session_not_found", "Upload session not found");
			assertSessionAcceptsChunks(snapshot);
			const refs = chunkVersions(snapshot.recoveryMetadata);
			if (snapshot.receivedChunks.includes(index)) oldPath = storedChunkPath(sessionId, index, refs[index]);
			const nextReceived = Array.from(new Set([...snapshot.receivedChunks, index])).sort((a, b) => a - b);
			const updated = await tx.mediaUploadSession.updateMany({
				where: {
					...owner,
					status: { in: ["PENDING", "UPLOADING"] },
					expiresAt: { gt: new Date() },
				},
				data: { receivedChunks: nextReceived, status: "UPLOADING", recoveryMetadata: {
					...(snapshot.recoveryMetadata && typeof snapshot.recoveryMetadata === "object" && !Array.isArray(snapshot.recoveryMetadata) ? snapshot.recoveryMetadata : {}),
					chunkVersions: { ...refs, [index]: ref },
				} },
			});
			if (updated.count !== 1) {
				const current = await tx.mediaUploadSession.findFirst({ where: owner });
				if (!current) throw new MediaUploadError("session_not_found", "Upload session not found");
				assertSessionAcceptsChunks(current);
				throw new MediaUploadError("chunk_append_conflict", "Upload session changed; please retry");
			}
			const view = toView(await tx.mediaUploadSession.findUniqueOrThrow({ where: { id: sessionId } }));
			commitPending = true;
			return view;
		});
		if (oldPath) await rm(oldPath, { force: true }).catch(error => logError("upload:old-chunk-cleanup", error));
		return result;
	} catch (error) {
		// A lost COMMIT reply may still have published this reference. Session cleanup owns ambiguous versions.
		if (!commitPending) await rm(staged, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** Assemble chunks into a single Buffer. Reads chunk-0..chunk-(N-1) in
 *  order. Throws if any chunk is missing. Does NOT mutate session state
 *  — caller decides when to flip to COMPLETED. */
export async function assembleMediaUploadChunks(
	sessionId: string,
	userId: string,
	options: { requireFinalizing?: boolean } = {},
): Promise<Buffer> {
	const row = await prisma.mediaUploadSession.findFirst({
		where: { id: sessionId, userId },
	});
	if (!row) {
		throw new MediaUploadError("session_not_found", "Upload session not found");
	}
	if (!(options.requireFinalizing ? row.status === "FINALIZING" : ["PENDING", "UPLOADING"].includes(row.status))) {
		throw new MediaUploadError("session_not_active", "Session is not active");
	}
	if (row.expiresAt.getTime() < Date.now()) {
		throw new MediaUploadError("session_expired", "Session has expired");
	}
	const refs = chunkVersions(row.recoveryMetadata);
	const received = new Set(row.receivedChunks);
	if (received.size !== row.totalChunks) {
		const missing: number[] = [];
		for (let i = 0; i < row.totalChunks; i++) {
			if (!received.has(i)) missing.push(i);
		}
		throw new MediaUploadError(
			"chunks_incomplete",
			`Missing ${missing.length} chunk(s): ${missing.slice(0, 5).join(",")}${missing.length > 5 ? "..." : ""}`,
		);
	}

	const totalSize = Number(row.totalSize);
	// In-memory assembly is for images only; storage uploads stream to a file
	// (assembleMediaUploadToFile) and may be far larger.
	if (!Number.isSafeInteger(totalSize) || totalSize < 0 || totalSize > MAX_IMAGE_UPLOAD_BYTES) {
		throw new MediaUploadError("total_size_too_large", "Invalid assembled upload size");
	}
	// Keep one output buffer plus the current chunk, instead of two full copies.
	const assembled = Buffer.allocUnsafe(totalSize);
	let offset = 0;
	for (let i = 0; i < row.totalChunks; i++) {
		const ref = refs[i];
		const buf = await readFile(storedChunkPath(sessionId, i, ref));
		const expected = Math.min(row.chunkSize, totalSize - offset);
		if (!received.has(i) || buf.length !== expected) {
			throw new MediaUploadError("chunk_size_unexpected", `Invalid stored chunk ${i}`);
		}
		if (ref && crypto.createHash("sha256").update(buf).digest("hex") !== ref.sha256) throw new MediaUploadError("chunk_invalid", "Chunk checksum mismatch");
		buf.copy(assembled, offset);
		offset += buf.length;
	}
	if (offset !== totalSize) {
		throw new MediaUploadError("chunk_size_mismatch", "Assembled size does not match upload session");
	}
	return assembled;
}

/** Storage finalizers claim ownership before streaming; no full-size Buffer. */
export async function assembleMediaUploadToFile(sessionId: string, userId: string): Promise<{ path: string; size: number; checksum: string }> {
	const row = await prisma.mediaUploadSession.findFirst({ where: { id: sessionId, userId, status: "FINALIZING" } });
	if (!row || row.status !== "FINALIZING") throw new MediaUploadError("session_not_active", "Upload finalization is not owned by this caller");
	const totalSize = Number(row.totalSize);
	if (!Number.isSafeInteger(totalSize) || totalSize < 0 || totalSize > (await readStorageUploadMaxBytes()) || !Number.isSafeInteger(row.chunkSize) || row.chunkSize < 1 || row.totalChunks !== Math.ceil(totalSize / row.chunkSize)) {
		throw new MediaUploadError("total_size_too_large", "Invalid assembled upload size");
	}
	const refs = chunkVersions(row.recoveryMetadata);
	const received = new Set(row.receivedChunks);
	// The assembled copy is as large as the upload again.
	const assembledPath = path.join(sessionDir(sessionId), `assembled-${crypto.randomUUID()}.tmp`);
	const hash = crypto.createHash("sha256");
	async function* chunks() {
		for (let index = 0; index < row!.totalChunks; index++) {
			if (!received.has(index)) throw new MediaUploadError("chunks_incomplete", "Upload has missing chunks");
			const expected = Math.min(row!.chunkSize, totalSize - index * row!.chunkSize);
			let bytes = 0;
			const ref = refs[index];
			const digest = ref && crypto.createHash("sha256");
			for await (const chunk of createReadStream(storedChunkPath(sessionId, index, ref), { highWaterMark: 64 * 1024 })) {
				const buffer = chunk as Buffer;
				bytes += buffer.length;
				if (bytes > expected) throw new MediaUploadError("chunk_size_unexpected", `Invalid stored chunk ${index}`);
				digest?.update(buffer);
				hash.update(buffer);
				yield buffer;
			}
			if (digest && digest.digest("hex") !== ref.sha256) throw new MediaUploadError("chunk_invalid", "Chunk checksum mismatch");
			if (bytes !== expected) throw new MediaUploadError("chunk_size_unexpected", `Invalid stored chunk ${index}`);
		}
	}
	const release = await reserveUploadAssembly(totalSize);
	try {
		await pipeline(Readable.from(chunks()), createWriteStream(assembledPath, { flags: "wx", mode: 0o600 }));
		return { path: assembledPath, size: totalSize, checksum: hash.digest("hex") };
	} catch (error) {
		await rm(assembledPath, { force: true }).catch(() => undefined);
		throw error;
	} finally { release(); }
}

/** Mark a session COMPLETED. Computes sha256 of the assembled buffer.
 *  Caller passes the buffer (already assembled) to avoid re-reading.
 *  Uses updateMany with userId in where for atomic ownership check. */
export async function completeMediaUploadSession(params: {
	sessionId: string;
	userId: string;
	buffer?: Buffer;
	checksum?: string;
	resultImageId?: string;
	allowedStatuses?: Array<"PENDING" | "UPLOADING" | "FINALIZING">;
	transaction?: Prisma.TransactionClient;
	finalizationToken?: string;
}): Promise<MediaUploadSessionView> {
	const { sessionId, userId, buffer, resultImageId } = params;
	const allowedStatuses = params.allowedStatuses ?? ["PENDING", "UPLOADING"];
	const checksum = buffer ? crypto.createHash("sha256").update(buffer).digest("hex") : params.checksum;
	if (!checksum || !/^[a-f0-9]{64}$/.test(checksum)) throw new MediaUploadError("invalid_checksum", "A SHA-256 checksum is required");
	const db = params.transaction ?? prisma;
	// Only active or explicitly claimed sessions may complete.
	const updateResult = await db.mediaUploadSession.updateMany({
		where: {
			id: sessionId,
			userId,
			status: { in: allowedStatuses },
			...(params.finalizationToken ? { finalizationToken: params.finalizationToken, finalizationLeaseUntil: { gt: new Date() } } : {}),
		},
		data: {
			status: "COMPLETED",
			checksum,
			resultImageId: resultImageId ?? null,
			completedAt: new Date(),
		},
	});
	if (updateResult.count === 0) {
		const existing = await db.mediaUploadSession.findFirst({
			where: { id: sessionId, userId },
			select: { status: true },
		});
		if (!existing) {
			throw new MediaUploadError(
				"session_not_found",
				"Upload session not found or does not belong to the current user",
			);
		}
		throw new MediaUploadError(
			"session_not_active",
			`Session status is ${existing.status}; only PENDING/UPLOADING sessions can be completed`,
		);
	}
	const row = await db.mediaUploadSession.findUniqueOrThrow({
		where: { id: sessionId },
	});
	// Transaction callers clean up only after commit so rollback retains chunks.
	if (!params.transaction) await cleanupMediaUploadTempDir(sessionId).catch((err) => {
		logError("media-upload:cleanup-failed", err);
	});
	return toView(row);
}

/** Cancel a session. Cleans up the temp dir. */
export async function cancelMediaUploadSession(
	sessionId: string,
	userId: string,
	teamId: string | null = null,
	allowAllCustomers = false,
): Promise<MediaUploadSessionView> {
	// Only active sessions may cancel — refuse flipping COMPLETED/FAILED back.
	const scope = { id: sessionId, userId, ...(allowAllCustomers ? {} : { teamId }), teamBound: true };
	const updateResult = await prisma.mediaUploadSession.updateMany({
		where: {
			...scope,
			status: { in: ["PENDING", "UPLOADING"] },
		},
		data: { status: "CANCELLED" },
	});
	if (updateResult.count === 0) {
		const existing = await prisma.mediaUploadSession.findFirst({
			where: scope,
			select: { status: true },
		});
		if (!existing) {
			throw new MediaUploadError(
				"session_not_found",
				"Upload session not found or does not belong to the current user",
			);
		}
		throw new MediaUploadError(
			"session_not_active",
			`Session status is ${existing.status}; only PENDING/UPLOADING sessions can be cancelled`,
		);
	}
	const row = await prisma.mediaUploadSession.findUniqueOrThrow({
		where: { id: sessionId },
	});
	await cleanupMediaUploadTempDir(sessionId).catch((err) => {
		logError("media-upload:cleanup-failed", err);
	});
	return toView(row);
}

/** Remove a session's temp dir. Idempotent. */
export async function cleanupMediaUploadTempDir(
	sessionId: string,
): Promise<void> {
	await rm(sessionDir(sessionId), { recursive: true, force: true });
}

/** Sweep expired sessions + their temp dirs. Returns number cleaned. */
export async function sweepExpiredMediaUploadSessions(): Promise<number> {
	const now = new Date();
	const expired = await prisma.mediaUploadSession.findMany({
		where: {
			expiresAt: { lt: now },
			status: { in: ["PENDING", "UPLOADING"] },
		},
		select: { id: true },
		take: 1000, // P2: 单 sweep 过期 session 数,>1k 即异常
	});
	let cancelled = 0;
	for (const row of expired) {
		const result = await prisma.mediaUploadSession.updateMany({
			where: { id: row.id, status: { in: ["PENDING", "UPLOADING"] }, expiresAt: { lt: now } },
			data: { status: "CANCELLED" },
		});
		if (result.count === 0) continue;
		cancelled += result.count;
		await cleanupMediaUploadTempDir(row.id).catch(() => undefined);
	}
	return cancelled;
}

/** Read chunk files in a session temp dir. Test helper. */
export async function readSessionTempDir(sessionId: string): Promise<string[]> {
	try {
		return (await readdir(sessionDir(sessionId))).sort();
	} catch (err) {
		if (
			err instanceof Error &&
			"code" in err &&
			(err as NodeJS.ErrnoException).code === "ENOENT"
		) {
			return [];
		}
		throw err;
	}
}

/** Re-export the error class + Prisma namespace for tests / routes. */
export { MediaUploadError, Prisma };
