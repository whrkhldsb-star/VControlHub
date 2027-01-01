/**
 * Downloads helpers — shared utilities for the downloads API route.
 * Extracted from route.ts for maintainability.
 */

import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { prisma } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { type Aria2Status, computeProgress } from "@/lib/aria2/service";
import { formatBytes, formatBytesPerSecond } from "@/lib/format/bytes";
import { ValidationError } from "@/lib/errors";
import { isHostKeyRejection, isSshAuthenticationFailure } from "@/lib/ssh/host-key-error";
import { isRecord } from "@/lib/type-guards";
import { getDownloadTargetRelativePath } from "@/lib/downloads/target-path";
import { toRemoteChildPath } from "@/lib/downloads/remote-command";
import path from "path";
import { isPlainDownloadName } from "@/lib/downloads/file-name";
import { t } from "@/lib/i18n/service-translations";

/* File name sanitization */

export function normalizeDownloadFileName(fileName: string | null | undefined): string | null {
  const value = (fileName ?? "").trim();
  if (!value) return null;
  if (value.includes("\0") || value.includes("/") || value.includes("\\")) {
    throw new ValidationError(t("backend.downloads.downloadFilenameCannotContainPathSeparators"));
  }
  if (value === "." || value === "..") {
    throw new ValidationError(t("backend.downloads.downloadFilenameCannotContain"));
  }
  if (!isPlainDownloadName(value)) {
    throw new ValidationError(t("backend.downloads.downloadFilenameInvalid"));
  }
  return value;
}

export function deriveDownloadFileNameFromUrl(url: string | null | undefined): string | null {
  try {
    const parsed = new URL(url ?? "");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const lastSegment = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() ?? "");
    return normalizeDownloadFileName(lastSegment) || null;
  } catch {
    return null;
  }
}

/* ── Path helpers ──────────────────────────────────────── */

export function relativePathFromDownloadTarget(
  basePath: string | null | undefined,
  targetPath: string,
  fileName: string,
): string | null {
  try {
    return getDownloadTargetRelativePath(basePath, toRemoteChildPath(targetPath, fileName)) || null;
  } catch (error) {
    if (error instanceof ValidationError) return null;
    throw error;
  }
}

/* ── File entry indexing ───────────────────────────────── */

export async function indexDownloadedFileEntry(input: {
  storageNode: { id: string; basePath: string | null } | null | undefined;
  targetPath: string;
  fileName: string | null | undefined;
  size: number | bigint | null | undefined;
  preserveRecycled?: boolean;
}, db?: Pick<Prisma.TransactionClient, "fileEntry">) {
  const safeFileName = normalizeDownloadFileName(input.fileName);
  if (!input.storageNode?.id || !safeFileName) return;

  const relativePath = relativePathFromDownloadTarget(input.storageNode.basePath, input.targetPath, safeFileName);
  if (!relativePath) return;

  const key = { storageNodeId: input.storageNode.id, relativePath };
  const data = { name: safeFileName, size: input.size == null ? null : BigInt(input.size), checksumSha256: null };
  const record = async (index: Pick<Prisma.TransactionClient, "fileEntry">) => {
    await index.fileEntry.createMany({ data: { ...key, ...data, entryType: "FILE" }, skipDuplicates: true });
    const updated = await index.fileEntry.updateMany({
      where: { ...key, entryType: "FILE", ...(input.preserveRecycled ? { isDeleted: false } : {}) },
      data: { ...data, isDeleted: false, deleteBatchId: null },
    });
    if (updated.count) return;
    if (input.preserveRecycled && await index.fileEntry.findFirst({ where: { ...key, entryType: "FILE", isDeleted: true }, select: { id: true } })) return;
    throw new ValidationError(t("backend.downloads.targetNotFile"));
  };
  if (db) await record(db);
  else await prisma.$transaction(record);
}

/* ── Aria2 status helpers ──────────────────────────────── */

/**
 * Relay downloads are not complete when aria2 finishes: the worker must still
 * transfer and index the artifact on the target VPS. Keep that intermediate
 * state RUNNING so list/refresh requests cannot terminate the workflow early.
 */
export function mapAria2RelayStatus(s: string): "RUNNING" | "FAILED" | "PENDING" {
  if (s === "error" || s === "removed") return "FAILED";
  if (s === "paused") return "PENDING";
  return "RUNNING";
}

/** aria2 reports byte counters as decimal strings; an absent or zero counter reads "0 B". */
const ARIA2_COUNTER = { zero: "0 B", fallback: "0 B" };

/** aria2 gives a magnet a single virtual file until it has a torrent info dictionary. */
export function isMagnetMetadata(st: Aria2Status): boolean {
  if (st.following) return false;
  const name = st.bittorrent?.info?.name;
  if (name) return name.startsWith("[METADATA]");
  const file = st.files?.[0];
  return !!file?.path && st.files.length === 1 && !file.uris?.length && path.basename(file.path).startsWith("[METADATA]");
}

/** Build a progress string from aria2 status */
export function buildProgressText(st: Aria2Status): string {
  const metadata = isMagnetMetadata(st);
  if (metadata && st.status === "active") {
    const peers = /^\d+$/.test(st.connections) ? st.connections : "0";
    return encodeStructuredMessage({ code: "backend.stored.downloadMetadata", params: { peers } });
  }
  if (metadata && st.status === "waiting") {
    return encodeStructuredMessage({ code: "backend.stored.downloadWaiting" });
  }
  const pct = computeProgress(st.completedLength, st.totalLength);
  const speed = formatBytesPerSecond(st.downloadSpeed, ARIA2_COUNTER);
  const completed = formatBytes(st.completedLength, ARIA2_COUNTER);
  const total = formatBytes(st.totalLength, ARIA2_COUNTER);
  const name =
    st.bittorrent?.info?.name ||
    (st.files?.[0]?.path ? path.basename(st.files[0].path) : "");
  const filename = name && !metadata ? ` · ${name}` : "";
  if (st.status === "active") {
    return encodeStructuredMessage({ code: "backend.stored.downloadActive", params: { pct, speed, completed, total, filename } });
  }
  if (st.status === "complete") {
    return encodeStructuredMessage({ code: "backend.stored.downloadDone", params: { total, filename } });
  }
  if (st.status === "error") {
    return encodeStructuredMessage({ code: "backend.stored.downloadError", params: { completed, total } });
  }
  return encodeStructuredMessage({
    code: st.status === "paused" ? "backend.stored.downloadPaused" : "backend.stored.downloadBytes",
    params: { pct, completed, total },
  });
}

/* ── Error message sanitization ────────────────────────── */

export function getPublicDownloadError(error: unknown, checkingTarget = false): string {
  if (isSshAuthenticationFailure(error)) {
    return encodeStructuredMessage({ code: "backend.downloads.error.noCredentials" });
  }
  // A timeout while resolving the source URL says nothing about the target.
  if (checkingTarget && isRecord(error)) {
    if (isHostKeyRejection(error)) return encodeStructuredMessage({ code: "backend.downloads.error.targetHostKey" });
    if (error.code === "ETIMEDOUT" || error.level === "client-timeout") {
      return encodeStructuredMessage({ code: "backend.downloads.error.targetTimeout" });
    }
    if (error.level === "client-socket" ||
      ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN"].includes(String(error.code))) {
      return encodeStructuredMessage({ code: "backend.downloads.error.targetUnreachable" });
    }
  }
  return encodeStructuredMessage({ code: "backend.downloads.error.executionFailed" });
}

/* ── Misc helpers ──────────────────────────────────────── */

export function isMagnetLink(url: string): boolean {
  return url.startsWith("magnet:?");
}
