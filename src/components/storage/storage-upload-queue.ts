"use client";

import { api, ApiError, type DraftIdentity } from "@/lib/http/api-client";
import { isRecord } from "@/lib/type-guards";
import {
  cancelStorageFileUpload,
  STORAGE_CHUNKED_THRESHOLD_BYTES,
  uploadStorageFileChunked,
} from "./storage-chunked-upload";
import { randomId } from "@/lib/ui/random-id";
import { withRateLimitRetry } from "./rate-limit-retry";

export type UploadState =
  | "pending"
  | "uploading"
  | "finalizing"
  | "paused"
  | "cancelling"
  | "cancelled"
  | "success"
  | "error"
  | "cancel-error"
  | "unknown";
export type QueuedUpload = {
  id: string;
  name: string;
  nodeId: string;
  path: string;
  size: number;
  state: UploadState;
  percent: number;
  error?: string;
  /** A translation key for something worth saying that is not a failure, e.g. waiting out a rate limit. */
  notice?: string;
  /** Refused because a file of that name is already there: trying again replaces it. */
  conflict?: boolean;
  /** Refused because this recycle-bin entry holds the name and could not make room: the panel opens the bin at it. */
  recycleBinEntryId?: string;
};
type UploadRecord = {
  file: File;
  controller?: AbortController;
  cancelRequested?: boolean;
  /** The name is believed free: the server refuses instead of replacing a file that is there after all. */
  refuseExisting?: boolean;
  quickShare?: boolean;
  retryUnknown?: boolean;
};
/** A file to upload. `replace` says the person agreed to replace a file of that name. */
export type UploadRequest = { file: File; path: string; replace?: boolean; quickShare?: boolean };
/** States a new drop of the same file may take over: nothing is on its way for them. */
const REPLACEABLE_STATES: readonly UploadState[] = ["error", "unknown"];
export type UploadResult = { relativePath: string; size: number };

/** Browser-owned transfer queue. File objects survive SPA route/dialog changes;
 * transport sessions persist acknowledged chunks across an explicit re-selection. */
export class StorageUploadQueue {
  constructor(readonly scope = "", readonly identity?: DraftIdentity) {}
  private snapshot: QueuedUpload[] = [];
  private listeners = new Set<() => void>();
  private records = new Map<string, UploadRecord>();
  private active = new Set<string>();
  private disposed = false;
  readonly subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  readonly getSnapshot = () => this.snapshot;
  private emit() {
    this.snapshot = [...this.snapshot];
    for (const listener of this.listeners) listener();
  }
  private update(id: string, patch: Partial<QueuedUpload>) {
    this.snapshot = this.snapshot.map((item) =>
      item.id === id ? { ...item, ...patch } : item,
    );
    this.emit();
  }
  enqueue(
    files: UploadRequest[],
    nodeId: string,
  ): string[] {
    if (this.disposed) return [];
    // A failed or unconfirmed upload gives its place to the same file dropped again: it used to
    // refuse the drop as a duplicate, with no way to retry it either.
    const superseded = new Set(
      this.snapshot
        .filter((item) => item.nodeId === nodeId && REPLACEABLE_STATES.includes(item.state) && !this.active.has(item.id)
          && files.some(({ path }) => path === item.path))
        .map((item) => item.id),
    );
    if (files.length + this.snapshot.length - superseded.size > 1000)
      throw new Error("storageUpload.queueFull");
    const destinations = new Set<string>();
    for (const { path } of files) {
      if (
        destinations.has(path) ||
        this.snapshot.some(
          (item) =>
            item.nodeId === nodeId &&
            item.path === path &&
            !superseded.has(item.id) &&
            !["success", "cancelled"].includes(item.state),
        )
      )
        throw new Error("storageUpload.duplicate");
      destinations.add(path);
    }
    for (const id of superseded) this.records.delete(id);
    this.snapshot = this.snapshot.filter((item) => !superseded.has(item.id));
    const ids: string[] = [];
    for (const { file, path, replace, quickShare } of files) {
      const id = randomId();
      this.records.set(id, { file, refuseExisting: replace === false, quickShare });
      this.snapshot = [
        ...this.snapshot,
        {
          id,
          name: path,
          path,
          nodeId,
          size: file.size,
          state: "pending",
          percent: 0,
        },
      ];
      ids.push(id);
    }
    this.emit();
    this.pump();
    return ids;
  }
  pause(id: string) {
    const item = this.snapshot.find((entry) => entry.id === id);
    if (!item || !["pending", "uploading"].includes(item.state)) return;
    this.update(id, { state: "paused" });
    this.records.get(id)?.controller?.abort();
  }
  resume(id: string) {
    const item = this.snapshot.find((entry) => entry.id === id);
    if (
      !item ||
      this.disposed ||
      this.active.has(id) ||
      !["paused", "error", "cancel-error"].includes(item.state)
    )
      return;
    const record = this.records.get(id);
    if (!record) return;
    // Sending again after "already exists" replaces the file: the person asked for it by pressing the button.
    if (item.conflict) record.refuseExisting = false;
    if (item.state === "cancel-error") {
      this.update(id, { state: "cancelling", error: undefined });
      void this.cleanup(item, record);
      return;
    }
    this.update(id, { state: "pending", error: undefined, conflict: undefined, recycleBinEntryId: undefined });
    this.pump();
  }
  /**
   * Send an upload with an unconfirmed result again. Never done on its own, and not what
   * `resume` does: the first attempt may have been written, so this is the person's decision, made with the
   * "Upload again" button, to replace whatever is there. Such an item used to have no button at all and
   * refused the same file dropped again as a duplicate.
   */
  retryUnknown(id: string) {
    const item = this.snapshot.find((entry) => entry.id === id);
    const record = this.records.get(id);
    if (!item || !record || this.disposed || this.active.has(id) || item.state !== "unknown") return;
    record.refuseExisting = false;
    record.retryUnknown = true;
    this.update(id, { state: "pending", error: undefined, conflict: undefined, percent: 0 });
    this.pump();
  }
  /** Take an unconfirmed upload off the list without sending it again. */
  dismiss(id: string) {
    const item = this.snapshot.find((entry) => entry.id === id);
    if (!item || item.state !== "unknown" || this.active.has(id)) return;
    this.records.delete(id);
    this.snapshot = this.snapshot.filter((entry) => entry.id !== id);
    this.emit();
  }
  cancel(id: string) {
    const item = this.snapshot.find((entry) => entry.id === id);
    const record = this.records.get(id);
    if (
      !item ||
      !record ||
      ["finalizing", "success", "cancelling", "cancelled", "unknown"].includes(item.state)
    )
      return;
    record.cancelRequested = true;
    this.update(id, { state: "cancelling", notice: undefined, error: undefined });
    record.controller?.abort();
    if (!this.active.has(id)) void this.cleanup(item, record);
  }
  private async cleanup(item: QueuedUpload, record: UploadRecord) {
    this.active.add(item.id);
    try {
      if (record.file.size >= STORAGE_CHUNKED_THRESHOLD_BYTES)
        await cancelStorageFileUpload(
          record.file,
          item.nodeId,
          item.path,
          this.scope,
          this.identity,
        );
      this.records.delete(item.id);
      this.update(item.id, { state: "cancelled", error: undefined });
    } catch (error) {
      this.update(item.id, {
        state: "cancel-error",
        error: String(error instanceof Error ? error.message : error),
      });
    } finally {
      this.active.delete(item.id);
      this.emit();
      this.pump();
    }
  }
  canClear(item: QueuedUpload) {
    return ["success", "cancelled", "unknown"].includes(item.state) && !this.isSettling(item.id);
  }
  clearFinished() {
    const finished = this.snapshot.filter((item) => this.canClear(item));
    for (const item of finished) this.records.delete(item.id);
    const ids = new Set(finished.map((item) => item.id));
    this.snapshot = this.snapshot.filter((item) => !ids.has(item.id));
    this.emit();
  }
  isSettling(id: string) {
    return this.active.has(id);
  }
  dispose() {
    this.disposed = true;
    for (const record of this.records.values()) record.controller?.abort();
    this.listeners.clear();
  }
  private pump() {
    if (this.disposed) return;
    for (const item of this.snapshot) {
      if (this.active.size >= 2) break;
      if (item.state !== "pending" || this.active.has(item.id)) continue;
      // Two writes to the same destination must never race, including retries.
      if (
        this.snapshot.some(
          (other) =>
            this.active.has(other.id) &&
            other.nodeId === item.nodeId &&
            other.path === item.path,
        )
      )
        continue;
      this.active.add(item.id);
      void this.run(item);
    }
  }
  private async run(item: QueuedUpload) {
    const record = this.records.get(item.id)!;
    const controller = new AbortController();
    const retryUnknown = record.retryUnknown;
    record.retryUnknown = false;
    record.controller = controller;
    this.update(item.id, { state: "uploading" });
    try {
      let result: UploadResult;
      if (record.file.size >= STORAGE_CHUNKED_THRESHOLD_BYTES) {
        result = await uploadStorageFileChunked({
          file: record.file,
          storageNodeId: item.nodeId,
          relativePath: item.path,
          refuseExisting: record.refuseExisting,
          quickShare: record.quickShare,
          retryUnknown,
          signal: controller.signal,
          scope: this.scope,
          identity: this.identity,
          onProgress: (progress) =>
            this.update(item.id, { percent: progress.percent }),
          onFinalizing: () => this.update(item.id, { state: "finalizing" }),
        });
      } else {
        // Single-shot writes cannot be paused once submitted: aborting their
        // response would not undo a server commit. Let them settle truthfully.
        // A 429 is the exception that is safe to repeat: the limit is checked before the body is read, so
        // nothing was written. A folder of small files is one request each and used to lose every file
        // past the limit for good; the queue now waits as long as the server asked and sends it again.
        // Only the wait can be paused or cancelled, never a request that is on its way.
        result = await withRateLimitRetry(
          () => {
            this.update(item.id, { state: "finalizing", notice: undefined });
            const body = new FormData();
            body.set("storageNodeId", item.nodeId);
            body.set("relativePath", item.path);
            body.set("file", record.file);
            if (record.refuseExisting) body.set("ifExists", "fail");
            return api.post<UploadResult>("/api/storage/local", body, this.identity);
          },
          {
            signal: controller.signal,
            onWait: () => this.update(item.id, { state: "uploading", notice: "storageUpload.rateLimited" }),
          },
        );
      }
      if (record.cancelRequested) return;
      this.update(item.id, {
        state: "success",
        notice: undefined,
        percent: 100,
        path: result.relativePath ?? item.path,
        size: result.size ?? item.size,
      });
      this.records.delete(item.id);
    } catch (error) {
      if (!controller.signal.aborted && error instanceof ApiError && error.status === 409 &&
          error.code === "CONFLICT" && (error.body.targetExists === true ||
            (isRecord(error.body.details) && error.body.details.targetExists === true))) {
        // Nothing was written: a file of that name is there which nobody was asked about.
        this.update(item.id, { state: "error", notice: undefined, conflict: true, error: "storageUpload.exists" });
      } else if (!controller.signal.aborted && error instanceof ApiError && error.status === 409 && error.code === "CONFLICT" &&
          isRecord(error.body.details) && typeof error.body.details.recycleBinEntryId === "string") {
        this.update(item.id, { state: "error", notice: undefined, error: error.message, recycleBinEntryId: error.body.details.recycleBinEntryId });
      } else if (!controller.signal.aborted) {
        const stillFinalizing = retryUnknown && error instanceof ApiError && error.code === "UPLOAD_FINALIZATION_BUSY";
        const submitted = this.snapshot.find((entry) => entry.id === item.id)?.state === "finalizing";
        const uncertain = stillFinalizing || (error instanceof ApiError && error.code === "UPLOAD_OUTCOME_UNKNOWN") ||
          ((submitted || retryUnknown) && (!(error instanceof ApiError) || error.status >= 500));
        this.update(item.id, {
          state: uncertain ? "unknown" : "error",
          notice: undefined,
          error: stillFinalizing ? "storageUpload.finalizing" : uncertain
            ? "storageUpload.unknown"
            : error instanceof Error
              ? error.message
              : String(error),
        });
      } else {
        // Paused or cancelled while waiting for the rate limit: the wait is over, so is its notice.
        this.update(item.id, { notice: undefined });
      }
    } finally {
      if (record.cancelRequested) await this.cleanup(item, record);
      this.active.delete(item.id);
      this.emit();
      this.pump();
    }
  }
}
