import { apiCopy } from "@/lib/i18n/api-copy";
import { localTarForceLocalArgs, resolveLocalTarBinary } from "@/lib/runtime/tar-binary";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { publishLocalFile } from "@/lib/storage/publish-local-file";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest, NextResponse } from "next/server";

import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { compressFilesBodySchema } from "@/lib/files/schema";
import {
  assertStorageAccess,
  getStorageWriteCapacity,
  largestAllowedWrite,
  lockStorageWriteAccess,
  releaseStorageQuotaGuard,
} from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { createFileEntry } from "@/lib/storage/service";
import { assertNotRecycled, normalizeIndexedPath, recycledAround } from "@/lib/storage/archive-access";
import { localTarExclusion } from "@/lib/storage/archive-stream";
import { expandStorageBasePath, resolveStoragePathWithinBase } from "@/lib/storage/path-utils";
import { UPLOAD_DISK_RESERVE_BYTES, freeBytesOn } from "@/lib/upload/limits";

const execFileAsync = promisify(execFile);

const MAX_CONCURRENT_COMPRESSIONS = 4;
const MAX_CONCURRENT_COMPRESSIONS_PER_USER = 2;
let activeCompressions = 0;
const activeCompressionsByUser = new Map<string, number>();

function acquireCompressionSlot(userId: string): (() => void) | null {
  const userCount = activeCompressionsByUser.get(userId) ?? 0;
  if (activeCompressions >= MAX_CONCURRENT_COMPRESSIONS || userCount >= MAX_CONCURRENT_COMPRESSIONS_PER_USER) {
    return null;
  }
  activeCompressions += 1;
  activeCompressionsByUser.set(userId, userCount + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCompressions = Math.max(0, activeCompressions - 1);
    const current = activeCompressionsByUser.get(userId) ?? 1;
    if (current <= 1) activeCompressionsByUser.delete(userId);
    else activeCompressionsByUser.set(userId, current - 1);
  };
}

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.compression.failed.0dc061b7"),
      bodySchema: compressFilesBodySchema,
    },
    async ({ session, body }) => {
      const { storageNodeId, targetDir } = body;
      const relativePaths = body.relativePaths.map((relativePath) => normalizeIndexedPath(relativePath.replaceAll("\\", "/")));
      const outputName = normalizeArchiveName(body.outputName);
      const targetRelativeDir = normalizeIndexedPath(targetDir?.replaceAll("\\", "/") ?? path.posix.dirname(relativePaths[0] ?? ""));
      const outputRelativePath = path.posix.join(targetRelativeDir, outputName);

      const node = await prisma.storageNode.findFirst({
        where: { id: storageNodeId, ...teamWhere(session) },
        select: { id: true, driver: true, basePath: true },
      });
      if (!node) throw new NotFoundError(apiCopy("apiCopy.storage.node.not.found.3b3ec488"));
      if (node.driver !== "LOCAL") {
        return NextResponse.json({ error: apiCopy("apiCopy.only.local.storage.node.batch.compression.is.supported.e0ba1ea9") }, { status: 400 });
      }

      const writeDecision = await assertStorageAccess({
        session,
        storageNodeId: node.id,
        relativePath: targetRelativeDir,
        operation: "write",
      });
      if (!writeDecision.allowed) {
        return NextResponse.json({ error: storageAccessDeniedCopy(writeDecision.reason) }, { status: 403 });
      }

      const outputResolved = resolveStoragePathWithinBase(node.basePath, outputRelativePath);
      if (!outputResolved.ok) return NextResponse.json({ error: outputResolved.reason }, { status: 400 });

      const indexedOutput = () => prisma.fileEntry.findFirst({
        where: { storageNodeId: node.id, relativePath: process.platform === "win32" ? { equals: outputRelativePath, mode: "insensitive" } : outputRelativePath },
        select: { id: true },
      });
      const conflict = () => NextResponse.json({ error: apiCopy("apiCopy.target.archive.already.exists.18a7a63f", { v0: String(outputRelativePath) }) }, { status: 409 });
      if (await indexedOutput() || await pathExists(outputResolved.path)) return conflict();
      await assertNotRecycled(node.id, outputRelativePath, "write", node.driver);

      const inputs: string[] = [];
      const excluded: string[] = [];
      for (const relativePath of relativePaths) {
        if (!relativePath) return NextResponse.json({ error: apiCopy("apiCopy.files.op.invalid") }, { status: 400 });
        if (relativePath === outputRelativePath) {
          return NextResponse.json({ error: apiCopy("apiCopy.cannot.include.the.target.archive.in.itself.42093cb4") }, { status: 400 });
        }
        const readDecision = await assertStorageAccess({
          session,
          storageNodeId: node.id,
          relativePath,
          operation: "read",
        });
        if (!readDecision.allowed) {
          return NextResponse.json({ error: storageAccessDeniedCopy(readDecision.reason) }, { status: 403 });
        }
        const resolved = resolveStoragePathWithinBase(node.basePath, relativePath);
        if (!resolved.ok) return NextResponse.json({ error: resolved.reason }, { status: 400 });
        if (!await pathExists(resolved.path)) throw new NotFoundError(apiCopy("apiCopy.file.not.found.c7066170", { v0: String(relativePath) }));
        // Deleting only marks the index; the bytes are still on disk. An archive made from the folder would
        // bring deleted files back as new, visible, shareable ones.
        await assertNotRecycled(node.id, relativePath, "read", node.driver);
        const recycled = await recycledAround(node.id, relativePath, node.driver);
        if (recycled.onPath) throw new NotFoundError(apiCopy("apiCopy.file.not.found.c7066170", { v0: String(relativePath) }));
        if (process.platform === "win32" && recycled.below.length) {
          const physical = await fs.realpath(resolved.path);
          for (const member of recycled.below) {
            const suffix = member.split("/").slice(relativePath.split("/").length).join("/");
            const actual = await fs.realpath(path.join(physical, suffix)).catch(error => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
            if (!actual) continue;
            const spelling = path.relative(physical, actual).split(path.sep).join("/");
            if (spelling.toLowerCase() !== suffix.toLowerCase()) throw new ValidationError(apiCopy("apiCopy.files.op.invalid"));
            excluded.push(path.posix.join(relativePath, spelling));
          }
        } else excluded.push(...recycled.below);
        inputs.push(relativePath);
      }

      await fs.mkdir(path.dirname(outputResolved.path), { recursive: true });
      const freeBytes = await freeBytesOn(path.dirname(outputResolved.path));
      if (freeBytes !== null && freeBytes < UPLOAD_DISK_RESERVE_BYTES) {
        return NextResponse.json({ error: storageAccessDeniedCopy("quota_exceeded") }, { status: 507 });
      }
      // Refuse early if the user has zero remaining write capacity under their
      // grant before spending CPU and temp disk running tar.
      const capacity = await getStorageWriteCapacity({
        session,
        storageNodeId: node.id,
        relativePath: outputRelativePath,
      });
      const maxAllowed = largestAllowedWrite(capacity);
      if (maxAllowed !== null && maxAllowed <= BigInt(0)) {
        return NextResponse.json({ error: storageAccessDeniedCopy("quota_exceeded") }, { status: 403 });
      }
      const releaseSlot = acquireCompressionSlot(session.userId);
      if (!releaseSlot) {
        return NextResponse.json({ error: apiCopy("apiCopy.files.op.busy") }, { status: 429 });
      }
      const stage = await fs.mkdtemp(path.join(path.dirname(outputResolved.path), ".vch-compress-"));
      const archive = path.join(stage, "archive");
      const base = path.resolve(expandStorageBasePath(node.basePath));
      try {
        const listPath = path.join(stage, "files.txt");
        await fs.writeFile(listPath, inputs.join("\0") + "\0");
        excluded.push(path.relative(base, stage).split(path.sep).join("/"));
        const exclusion = localTarExclusion(excluded, path.join(stage, "exclude.txt"));
        if (exclusion.fileContent !== null) await fs.writeFile(path.join(stage, "exclude.txt"), exclusion.fileContent);
        await execFileAsync(resolveLocalTarBinary(), ["-czf", archive, "-C", base, ...localTarForceLocalArgs(), ...exclusion.options, "--null", "-T", listPath], {
          maxBuffer: 10 * 1024 * 1024,
          timeout: 600_000,
        });
        const { size } = await fs.stat(archive);
        const admission = await lockStorageWriteAccess({
          session,
          storageNodeId: node.id,
          relativePath: outputRelativePath,
          operation: "write",
          writeBytes: size,
        });
        try {
          if (!admission.allowed) return NextResponse.json({ error: storageAccessDeniedCopy(admission.reason) }, { status: 403 });
          if (await indexedOutput()) return conflict();
          await assertNotRecycled(node.id, outputRelativePath, "write", node.driver);
          await publishLocalFile(archive, outputResolved.path, outputRelativePath);
          // If indexing fails, preserve the published bytes for reconciliation.
          await createFileEntry({ storageNodeId: node.id, name: outputName, entryType: "FILE", mimeType: "application/gzip", size, relativePath: outputRelativePath });
        } finally {
          await releaseStorageQuotaGuard(admission);
        }
        return NextResponse.json({
          message: apiCopy("apiCopy.created.archive.0d5ec1fd", { v0: outputRelativePath }),
          relativePath: outputRelativePath, name: outputName, size,
        });
      } finally {
        releaseSlot();
        for (const name of ["archive", "files.txt", "exclude.txt"]) await fs.rm(path.join(stage, name), { force: true });
        await fs.rmdir(stage);
      }
    },
  );
}

function normalizeArchiveName(name: string) {
  return name.toLowerCase().endsWith(".tar.gz") ? name : `${name}.tar.gz`;
}

async function pathExists(targetPath: string) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}
