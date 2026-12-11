// Shared types for the storage server-action modules.
// Kept here (outside of any "use server" boundary) so every focused action
// module can import the action-state shape without a cross-module dependency.

import { ForbiddenError } from "@/lib/errors";

/** Catch only authorization refusal, at requirePermission itself; redirects and faults must propagate. */
export function storagePermissionDenied(cause: unknown): { error: string } {
  if (cause instanceof ForbiddenError) return { error: cause.message };
  throw cause;
}

export type StorageActionState = {
  error?: string;
  success?: string;
};

/** One round of emptying the recycle bin. */
export type EmptyRecycleBinState = {
  error?: string;
  /** Entries (a folder counts once) permanently deleted in this round. */
  deleted: number;
  /** Entries this round could not delete; the first few are named in `failures`. */
  failed: number;
  failures: string[];
  /** Where the next round continues, or null when the bin has been gone through. */
  cursor: string | null;
};
