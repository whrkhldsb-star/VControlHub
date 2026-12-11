import { beforeEach, describe, expect, it, vi } from "vitest";
import * as archivePreviewCopy from "@/lib/i18n/dictionaries/archive-preview";
import * as downloadsPageCopy from "@/lib/i18n/dictionaries/downloads-page";
import * as uploadCopy from "@/lib/i18n/dictionaries/file-upload-dropzone";
import * as filesPageCopy from "@/lib/i18n/dictionaries/files-page";
import * as recycleBinCopy from "@/lib/i18n/dictionaries/recycle-bin-section";
import * as sharePageCopy from "@/lib/i18n/dictionaries/share-page";
import * as storageHardeningCopy from "@/lib/i18n/dictionaries/storage-hardening-api";
import * as storagePageCopy from "@/lib/i18n/dictionaries/storage-page";

beforeEach(() => {
  vi.resetAllMocks();
});

describe("Shard 3 polish", () => {
  it("keeps the two languages of every dictionary it touched in step", () => {
    for (const [name, copy] of Object.entries({ archivePreviewCopy, downloadsPageCopy, uploadCopy, filesPageCopy, recycleBinCopy, sharePageCopy, storageHardeningCopy, storagePageCopy })) {
      expect(Object.keys(copy.en).sort(), name).toEqual(Object.keys(copy.zh).sort());
    }
    // The recycle bin's new sentences (S3-P2-1) and the relock notice (S3-P2-6).
    for (const key of ["recycleBinSection.emptyBin.action", "recycleBinSection.emptyBin.confirmNode", "recycleBinSection.contains", "recycleBinSection.filter.node"]) {
      expect(recycleBinCopy.zh[key], key).toBeTruthy();
    }
    expect(sharePageCopy.en["sharePage.relock"]).toContain("password");
  });
});
