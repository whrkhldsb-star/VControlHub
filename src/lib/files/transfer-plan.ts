/**
 * The decisions of a copy or move to another storage node that need no I/O: the order the two nodes are locked in,
 * where a file waits until it is complete, which files a transport cannot carry, and when a moved source may go to
 * the recycle bin. Everything here reads driver capabilities, never driver names.
 */
import type { StorageDriver } from "@/lib/storage";

type StorageDriverCapabilities = StorageDriver["capabilities"];

export type TransferEnd = { nodeId: string; path: string };

/**
 * Both nodes' operation locks are always taken in this order, by node id: a move from A to B and one from B to A
 * then queue for the same first lock instead of each holding one and waiting for the other.
 */
export function transferLockOrder<T extends TransferEnd>(source: T, target: T): [T, T] {
  return source.nodeId <= target.nodeId ? [source, target] : [target, source];
}

export type TransferStaging =
  | { at: "beside-target" }
  | { at: "platform"; reserveBytes: number }
  | { refused: "source-bounded" | "target-bounded" | "platform-space" | "target-space"; limitBytes: number };

/**
 * Where one file of `size` bytes is written until it is complete. A node on the platform's own filesystem takes the
 * bytes beside the destination, where publishing it is a rename; every other node publishes from a file in the
 * platform's temporary folder, which must have the room first (`freeBytes`, null when unknown, less `reserveBytes`).
 */
export function transferStaging(input: {
  source: Pick<StorageDriverCapabilities, "streaming">;
  target: Pick<StorageDriverCapabilities, "transport" | "publication">;
  size: number;
  freeBytes: number | null;
  reserveBytes: number;
  /** A command Agent reads and writes a whole file in one command payload of at most this many bytes. */
  boundedBytes: number;
}): TransferStaging {
  const { source, target, size, freeBytes, reserveBytes, boundedBytes } = input;
  if (source.streaming === "bounded-buffer" && size > boundedBytes) {
    return { refused: "source-bounded", limitBytes: boundedBytes };
  }
  if (target.publication === "atomic-agent-write" && size > boundedBytes) {
    return { refused: "target-bounded", limitBytes: boundedBytes };
  }
  if (target.transport === "filesystem") {
    if (freeBytes !== null && freeBytes < size) return { refused: "target-space", limitBytes: freeBytes };
    return { at: "beside-target" };
  }
  if (freeBytes === null || freeBytes < size + reserveBytes) {
    return { refused: "platform-space", limitBytes: Math.max(0, (freeBytes ?? 0) - reserveBytes) };
  }
  return { at: "platform", reserveBytes };
}

/** What a written file must match before it counts as arrived: the source's size, and its checksum where known. */
export function transferMatches(
  source: { size: number; checksum?: string | null },
  written: { size: number; checksum: string },
): boolean {
  if (written.size !== source.size) return false;
  return !source.checksum || source.checksum === written.checksum;
}

export type TransferArrival = { arrived: number; total: number };

export type MoveOutcome<T> =
  | { recycled: T; arrival: TransferArrival }
  /** The copy stopped or did not match: the source stays where it is, whole. */
  | { kept: true; arrival: TransferArrival; error: unknown };

/**
 * A move to another node is a copy, then the source to the recycle bin: only once every item arrived and was compared
 * (`copy` resolves with all of them), never before and never for good. A copy that stops halfway keeps the source and
 * says how much arrived.
 */
export async function moveAfterCopy<T>(
  copy: (arrival: TransferArrival) => Promise<void>,
  recycle: () => Promise<T>,
  total: number,
): Promise<MoveOutcome<T>> {
  const arrival: TransferArrival = { arrived: 0, total };
  try {
    await copy(arrival);
  } catch (error) {
    return { kept: true, arrival, error };
  }
  if (arrival.arrived !== arrival.total) {
    return { kept: true, arrival, error: new Error("incomplete") };
  }
  return { recycled: await recycle(), arrival };
}
