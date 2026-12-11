import { beforeEach, describe, expect, it, vi } from "vitest";
const tree = vi.hoisted(() => ({
  /** Folder -> names of its sub-folders, as the storage itself has them. */
  folders: new Map<string, string[]>(),
  synced: [] as string[],
  failing: new Set<string>(),
  csrf: vi.fn(),
}));
import { effectiveDeleteOrphans } from "@/lib/sync/bidirectional";

beforeEach(() => {
  vi.clearAllMocks();
  tree.folders.clear();
  tree.synced.length = 0;
  tree.failing.clear();
});

describe("S3-P0-1 one-way mirror only deletes on the target when asked to", () => {
  it("leaves the target's extra files alone when delete orphans is off, for MIRROR too", () => {
    expect(effectiveDeleteOrphans("MIRROR", false)).toBe(false);
    expect(effectiveDeleteOrphans("mirror", false)).toBe(false);
    expect(effectiveDeleteOrphans("ONE_WAY", false)).toBe(false);
  });

  it("still deletes when the job says so, and never for a two-way merge", () => {
    expect(effectiveDeleteOrphans("MIRROR", true)).toBe(true);
    expect(effectiveDeleteOrphans("ONE_WAY", true)).toBe(true);
    expect(effectiveDeleteOrphans("BIDIRECTIONAL", true)).toBe(false);
  });
});
