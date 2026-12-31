"use client";

import { api, ApiError, type DraftIdentity } from "@/lib/http/api-client";
import type { MediaUploadSessionView } from "@/lib/storage/client";
import { uploadContentFingerprint } from "@/lib/upload/content-fingerprint";
import { uploadSessionUrl, STORAGE_UPLOAD_KEY, type SavedUploadSession } from "./chunked-upload-transport";

/** A chunked upload that this browser began and did not finish, and that nobody is sending now. */
export type InterruptedUpload = {
  /** Its localStorage key, which holds the digest of the file's content. */
  key: string;
  sessionId: string;
  filename: string;
  size: number;
  lastModified: number;
  nodeId: string;
  path: string;
  replace: boolean;
  quickShare?: boolean;
  percent: number;
};

const LOOKUP_CONCURRENCY = 5;
export const INTERRUPTED_PAGE_SIZE = 20;
const lockName = (sessionId: string) => `vch-upload:${sessionId}`;

/**
 * Marks a session as being sent by this tab for as long as `send` runs. The browser drops the mark with the tab, so
 * after a reload the session counts as interrupted, while another tab sees that it is on its way.
 */
export async function whileSendingUpload<T>(sessionId: string, send: () => Promise<T>): Promise<T> {
  // Without Web Locks (an insecure origin) nothing marks it: at worst another tab lists it too.
  return navigator.locks ? navigator.locks.request(lockName(sessionId), { mode: "shared" }, send) : send();
}

function savedUploads(scope: string, quickOnly: boolean) {
  // The key begins with the JSON array [scope, digest].
  const prefix = STORAGE_UPLOAD_KEY + JSON.stringify([scope]).slice(0, -1) + ",";
  const found: Array<{ key: string; saved: SavedUploadSession }> = [];
  try {
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      try {
        const saved = JSON.parse(window.localStorage.getItem(key) ?? "null") as SavedUploadSession | null;
        if (typeof saved?.sessionId === "string" && saved.sessionId && saved.storageNodeId && saved.relativePath &&
            (!quickOnly || saved.quickShare === true)) found.push({ key, saved });
      } catch {
        // A broken entry must not hide the next file in the same account.
      }
    }
  } catch {
    // No storage, or another program's value under our prefix: there is nothing to offer.
  }
  return found;
}

function forget(key: string, sessionId: string) {
  try {
    // Another tab may already have replaced this session under the same fingerprint.
    const current = JSON.parse(window.localStorage.getItem(key) ?? "null") as SavedUploadSession | null;
    if (current?.sessionId !== sessionId) return;
    window.localStorage.removeItem(key);
  } catch {
    // The next look reconciles with the server again.
  }
}

/** The uploads this account began here for this customer that stopped half-way, as the server still holds them. */
export async function listInterruptedUploads(
  scope: string, signal?: AbortSignal, quickOnly = false,
  include: (upload: SavedUploadSession) => boolean = () => true,
): Promise<InterruptedUpload[]> {
  const saved = savedUploads(scope, quickOnly);
  if (!saved.length) return [];
  const sending = new Set((await navigator.locks?.query())?.held?.map((lock) => lock.name) ?? []);
  const candidates = saved.filter(({ saved: entry }) => !sending.has(lockName(entry.sessionId)) && include(entry));
  async function read({ key, saved: entry }: typeof candidates[number]): Promise<InterruptedUpload | null> {
    try {
      const { session } = await api.get<{ session: MediaUploadSessionView }>(uploadSessionUrl(entry.sessionId), { signal });
      const waiting = (session.status === "PENDING" || session.status === "UPLOADING") && !session.recoveryRequired;
      if (session.storageNodeId !== entry.storageNodeId || session.relativePath !== entry.relativePath || session.totalSize !== entry.size) return null;
      // A finished, failed or uncertain one stays saved: choosing its file again reconciles it.
      if (!waiting || Date.parse(session.expiresAt) <= Date.now()) return null;
      return {
        key, sessionId: entry.sessionId, filename: entry.filename, size: entry.size, lastModified: entry.lastModified,
        nodeId: entry.storageNodeId!, path: entry.relativePath!, replace: !entry.refuseExisting,
        quickShare: entry.quickShare === true,
        percent: Math.floor(100 * session.receivedChunks.length / Math.max(1, session.totalChunks)),
      };
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) forget(key, entry.sessionId);
      return null;
    }
  }
  // The display limit counts resumable files. Completed or expired markers are still
  // useful when the original file is picked again and must not crowd out a later upload.
  const rows: InterruptedUpload[] = [];
  for (let offset = 0; offset < candidates.length && rows.length < INTERRUPTED_PAGE_SIZE; offset += LOOKUP_CONCURRENCY) {
    signal?.throwIfAborted();
    const next = await Promise.all(candidates.slice(offset, offset + LOOKUP_CONCURRENCY).map(read));
    for (const row of next) if (row) rows.push(row);
  }
  return rows.slice(0, INTERRUPTED_PAGE_SIZE);
}

/** Frees the chunks that arrived at once instead of when the session expires. */
export async function discardInterruptedUpload(upload: InterruptedUpload, identity?: DraftIdentity): Promise<void> {
  try {
    await api.delete(uploadSessionUrl(upload.sessionId), identity);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
  forget(upload.key, upload.sessionId);
}

/**
 * The chosen file under the name and date the upload began with, or null when its content is another. A phone hands
 * over the same video with a new date, sometimes a new name, each time it is picked; only the content tells.
 */
export async function matchInterruptedUpload(upload: InterruptedUpload, file: File): Promise<File | null> {
  if (file.size !== upload.size) return null;
  const same = new File([file], upload.filename, { type: file.type, lastModified: upload.lastModified });
  return upload.key.includes(`${JSON.stringify(await uploadContentFingerprint(same))}]`) ? same : null;
}
