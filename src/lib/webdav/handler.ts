/**
 * WebDAV storage adapter over VControlHub FileEntry and the node's storage driver.
 *
 * URL shape (served by route handlers):
 *   /api/webdav/{storageNodeId}/[...path]
 *
 * Supported methods: OPTIONS, PROPFIND, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY
 * Auth: Bearer API token or Basic (password = API token) with storage scopes.
 */
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BusinessError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { guessContentType } from "@/lib/http/mime-types";
import { nodeStreamToWeb } from "@/lib/http/node-to-web-stream";
import { RequestBodyTooLargeError } from "@/lib/http/request-body";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { uploadTmpDir } from "@/lib/runtime/work-dirs";
import { lockStorageWriteAccess, releaseStorageQuotaGuard } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { assertCanonicalWritePath, assertNotRecycled } from "@/lib/storage/archive-access";
import { getStorageDriverCapabilities } from "@/lib/storage/drivers";
import { writeStorageFileFromLocalPath } from "@/lib/storage/file-content";
import { snapshotFileVersionBeforeOverwrite } from "@/lib/storage/file-versions";
import { writeFileIndex } from "@/lib/storage/file-write-index";
import { statBackingObject } from "@/lib/storage/fs-backend";
import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { validateStorageFileIndex } from "@/lib/storage/schema";
import { parseStorageRange } from "@/lib/storage/streaming";
import { WebDavHttpError } from "@/lib/storage/webdav-client";
import { readStorageUploadMaxBytes } from "@/lib/storage/upload-limits";
import { assertUploadDiskReserve } from "@/lib/storage/upload-chunks";
import { MediaUploadError } from "@/lib/storage/upload-types";
import { WEBDAV_PUT_STAGING_PREFIX } from "@/lib/upload/staging";
import {
  buildWebDavHref,
  ensureDirectoryIndexAndBacking,
  entryName,
  findEntry,
  loadNode,
  parentRelativePath,
  requireAccess,
  type WebDavContext,
} from "./handler-internals";
import { openRepresentation, putConditionsPass } from "./representation";

export { handleWebDavCopy } from "./copy";
export { handleWebDavDelete } from "./delete";
export { normalizeWebDavRelativePath, type WebDavContext } from "./handler-internals";
export { handleWebDavMove } from "./move";
export { handleWebDavPropFind, handleWebDavPropPatch } from "./properties";

const webdavLogger = createLogger("webdav:handler");

export const WEBDAV_ALLOW_HEADER = "OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY";
/** What a resource that already exists allows: everything but MKCOL. */
const WEBDAV_ALLOW_HEADER_FOR_MAPPED_URL = WEBDAV_ALLOW_HEADER.replace("MKCOL, ", "");

export async function handleWebDavOptions(): Promise<Response> {
  return new Response(null, {
    status: 204,
    headers: {
      Allow: WEBDAV_ALLOW_HEADER,
      DAV: "1",
      "MS-Author-Via": "DAV",
      "Accept-Ranges": "bytes",
    },
  });
}

export async function handleWebDavGetHead(
  ctx: WebDavContext,
  method: "GET" | "HEAD",
): Promise<Response> {
  await requireAccess(ctx.session, ctx.storageNodeId, ctx.relativePath, "read");
  if (!ctx.relativePath) {
    await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "read");
    return new Response("WebDAV collection root", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  const node = await loadNode(ctx.storageNodeId, ctx.session);
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "read", node.driver, caseInsensitive);
  const entry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
  if (!entry) throw new NotFoundError(t("backend.webdav.resourceNotFound"));
  if (entry.entryType === "DIRECTORY") {
    return new Response("Collection", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const contentType =
    entry.mimeType ||
    guessContentType(entry.name) ||
    "application/octet-stream";
  const read = () => serveFileRepresentation(node, ctx, method, contentType);
  try {
    return await read();
  } catch (error) {
    // A pinned upstream GET can lose its version between stat and opening the stream.
    // No response headers have been sent. Recalculate the range once using the new revision.
    if (!(error instanceof ConflictError || (error instanceof WebDavHttpError && (error.status === 412 || error.status === 416)))) throw error;
    await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "read", node.driver);
    return read();
  }
}

async function serveFileRepresentation(
  node: Awaited<ReturnType<typeof loadNode>>, ctx: WebDavContext, method: "GET" | "HEAD", contentType: string,
) {
  const opened = await openRepresentation(node, ctx.relativePath, {
    metadataOnly: method === "HEAD",
    actorId: ctx.session.userId,
    teamId: ctx.session.currentTeamId,
  });
  let handedOff = false;
  try {
    const fileSize = opened.size;
    const validator = ctx.ifRange?.trim();
    const isStrongEtag = opened.strongForRange !== false && !opened.etag.startsWith("W/");
    const rangeMatches = ctx.ifRange == null || (isStrongEtag && validator === opened.etag) ||
      (isStrongEtag && opened.lastModified !== undefined && validator === opened.lastModified.toUTCString());
    const range = parseStorageRange(rangeMatches ? ctx.rangeHeader ?? null : null, fileSize);
    if (range instanceof Response) return range;
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(fileSize === 0 ? 0 : range.end - range.start + 1),
      "Accept-Ranges": "bytes",
      // The type comes from whoever uploaded the file. Opened in a browser that
      // holds cached Basic credentials for this origin, an uploaded HTML or SVG
      // would run with the application's cookies: never sniff, never script
      // (same as every other file response, see buildStorageStreamHeaders).
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    };
    headers.ETag = opened.etag;
    if (opened.lastModified) headers["Last-Modified"] = opened.lastModified.toUTCString();

    if (range.status === 206) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${fileSize}`;
    if (method === "HEAD") return new Response(null, { status: range.status, headers });
    const stream = await opened.stream(range.status === 206 ? { start: range.start, end: range.end } : undefined);
    const response = new Response(nodeStreamToWeb(stream), { status: range.status, headers });
    stream.once("close", () => { void opened.close().catch(error => webdavLogger.warn("WebDAV read cleanup failed", { error })); });
    handedOff = true;
    return response;
  } finally { if (!handedOff) await opened.close(); }
}

export async function handleWebDavPut(
  ctx: WebDavContext,
  request: Request,
): Promise<Response> {
  if (!ctx.relativePath) {
    throw new ValidationError(t("backend.webdav.cannotPutToCollectionRoot"));
  }
  // The body streams to a temp file: buffering it capped PUT at 100 MiB
  // and cost that much memory per concurrent upload. The limit is the storage
  // upload setting, the same as every other upload path.
  const maxBytes = await readStorageUploadMaxBytes();
  const temporaryPath = path.join(uploadTmpDir(), `${WEBDAV_PUT_STAGING_PREFIX}${randomUUID()}.tmp`);
  let size = 0;
  const tooLarge = () => new Response(
    t("backend.storageHardening.webdav.payloadTooLarge", { max: `${Math.round(maxBytes / (1024 * 1024))}MB` }),
    { status: 413 },
  );
  const declaredHeader = request.headers.get("content-length")?.trim() ?? "";
  // Absent for a chunked upload (Finder), which has no length to compare with.
  const declared = /^\d+$/.test(declaredHeader) ? Number(declaredHeader) : null;
  const metadata = {
    storageNodeId: ctx.storageNodeId,
    relativePath: ctx.relativePath,
    mimeType: request.headers.get("content-type") || guessContentType(entryName(ctx.relativePath)),
  };
  const DISK_RESERVE_CHECK_INTERVAL_BYTES = 16 * 1024 * 1024;
  try {
    if (declared !== null && declared > maxBytes) throw new RequestBodyTooLargeError(maxBytes);
    validateStorageFileIndex({ ...metadata, size: declared ?? 0 });
    // Fail fast on missing/foreign-tenant nodes, denied write grants/quotas, and low hub disk space
    // before opening a staging file in uploadTmpDir().
    await loadNode(ctx.storageNodeId, ctx.session);
    const preflightAccess = await requireAccess(
      ctx.session,
      ctx.storageNodeId,
      ctx.relativePath,
      "write",
      declared ?? 0,
    );
    await releaseStorageQuotaGuard(preflightAccess);
    await assertUploadDiskReserve(declared ?? 0);
    await mkdir(uploadTmpDir(), { recursive: true, mode: 0o700 });
    let nextReserveCheck = DISK_RESERVE_CHECK_INTERVAL_BYTES;
    const guard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > maxBytes) {
          callback(new RequestBodyTooLargeError(maxBytes));
          return;
        }
        if (declared === null && size >= nextReserveCheck) {
          nextReserveCheck += DISK_RESERVE_CHECK_INTERVAL_BYTES;
          void assertUploadDiskReserve(0).then(
            () => callback(null, chunk),
            (error) => callback(error instanceof Error ? error : new Error(String(error))),
          );
          return;
        }
        callback(null, chunk);
      },
    });
    const source = request.body
      ? Readable.fromWeb(request.body as import("node:stream/web").ReadableStream<Uint8Array>)
      : Readable.from([]);
    await pipeline(source, guard, createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }));
    // A body that ended early is not the file: storing it and answering 201
    // told the client its upload was complete. This happened to every PUT over
    // 10 MB while the proxy ran on this route (Next passed on only the first
    // megabytes of the body, and ended the stream cleanly), and anything else
    // that shortens a body on the way here must fail the same way.
    if (declared !== null && size !== declared) {
      throw new ValidationError(t("backend.webdav.incompleteRequestBody", { received: String(size), declared: String(declared) }));
    }
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    if (error instanceof RequestBodyTooLargeError) return tooLarge();
    if (error instanceof MediaUploadError && error.code === "insufficient_storage") {
      return new Response(error.message, {
        status: 507,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    throw error;
  }

  let putAccess: Awaited<ReturnType<typeof lockStorageWriteAccess>> | undefined;
  try {
    // Acquire the quota guard and path overwrite lock on a single advisory-lock
    // connection so concurrent PUTs cannot exhaust the lock pool via hold-and-wait.
    const decision = await lockStorageWriteAccess({
      session: ctx.session,
      storageNodeId: ctx.storageNodeId,
      relativePath: ctx.relativePath,
      operation: "write",
      writeBytes: size,
    });
    if (!decision.allowed) {
      throw new BusinessError(storageAccessDeniedCopy(decision.reason));
    }
    putAccess = decision;
    decision.assertHeld();
    const node = await loadNode(ctx.storageNodeId, ctx.session);
    const caseInsensitive = isCaseInsensitiveStorageNode(node);
    await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "write", node.driver, caseInsensitive, decision.assertHeld);
    await assertCanonicalWritePath(ctx.storageNodeId, ctx.relativePath, node.driver, caseInsensitive);
    const existing = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
    const physical = await statBackingObject({ storageNode: node, relativePath: ctx.relativePath });
    const conditional = request.headers.has("if-match") || request.headers.has("if-none-match");
    let expectedVersion: string | null | undefined;
    if (conditional) {
      const capabilities = getStorageDriverCapabilities(node.driver);
      const current = physical && !physical.isDirectory
        ? await openRepresentation(node, ctx.relativePath, { metadataOnly: capabilities.versionStrength === "weak-stat", actorId: ctx.session.userId, teamId: ctx.session.currentTeamId })
        : null;
      try {
        if (!putConditionsPass(request.headers, Boolean(physical), current?.etag ?? null)) return new Response(null, { status: 412 });
        if (physical && capabilities.conditionalReplacement === "destination-etag" && !current?.backingVersion) return new Response(null, { status: 412 });
        expectedVersion = physical ? current?.backingVersion : null;
        if (physical && capabilities.versionStrength === "weak-stat") expectedVersion = [physical.size, physical.lastModifiedMs].join(":");
      } finally { await current?.close(); }
    }
    if (existing?.entryType === "DIRECTORY" || physical?.isDirectory) {
      throw new ConflictError(
        t("backend.webdav.cannotOverwriteACollectionWithAFile"),
      );
    }

    const payload = validateStorageFileIndex({ ...metadata, size });

    const parentPath = parentRelativePath(ctx.relativePath);
    if (parentPath) {
      await ensureDirectoryIndexAndBacking({
        session: ctx.session,
        node,
        storageNodeId: ctx.storageNodeId,
        relativePath: parentPath,
      });
    }

    if (existing) {
      await snapshotFileVersionBeforeOverwrite({
        fileEntryId: existing.id, userId: ctx.session.userId, assertHeld: decision.assertHeld,
        reason: "UPLOAD", note: "WebDAV PUT overwrite",
      }).catch(() => undefined);
    }

    decision.assertHeld();
    const rollbackIndex = await writeFileIndex(payload, existing);
    let created = !physical;
    try {
      await writeStorageFileFromLocalPath(node, ctx.relativePath, temporaryPath, {
        guard: decision, expectedVersion, onPublished: value => { created = value; },
      });
    } catch (error) {
      await rollbackIndex().catch(rollbackError =>
        webdavLogger.error("WebDAV PUT index rollback failed", { error, rollbackError, relativePath: ctx.relativePath }));
      if (conditional && (error instanceof ConflictError || (error instanceof WebDavHttpError && error.status === 412))) return new Response(null, { status: 412 });
      throw error;
    }

    return new Response(null, {
      status: created ? 201 : 204,
      headers: {
        Location: buildWebDavHref(ctx.storageNodeId, ctx.relativePath, false),
      },
    });
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    if (putAccess) await releaseStorageQuotaGuard(putAccess);
  }
}

export async function handleWebDavMkcol(ctx: WebDavContext): Promise<Response> {
  if (!ctx.relativePath) {
    throw new ValidationError(t("backend.webdav.cannotMkcolAtRoot"));
  }
  await requireAccess(
    ctx.session,
    ctx.storageNodeId,
    ctx.relativePath,
    "write",
  );
  const node = await loadNode(ctx.storageNodeId, ctx.session);
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "write", node.driver, caseInsensitive);
  const existing = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
  if (existing) {
    // RFC 4918 §9.3.1: MKCOL on a mapped URL is 405. A 409 means "an
    // intermediate collection is missing", and clients act on the difference:
    // a sync client that creates its folders on every run (Joplin, rclone
    // mkdir) takes 405 as "already there" and 409 as a failure.
    return new Response(t("backend.webdav.resourceAlreadyExists"), {
      status: 405,
      headers: { Allow: WEBDAV_ALLOW_HEADER_FOR_MAPPED_URL, "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  await ensureDirectoryIndexAndBacking({
    session: ctx.session,
    node,
    storageNodeId: ctx.storageNodeId,
    relativePath: ctx.relativePath,
  });

  return new Response(null, {
    status: 201,
    headers: {
      Location: buildWebDavHref(ctx.storageNodeId, ctx.relativePath, true),
    },
  });
}
