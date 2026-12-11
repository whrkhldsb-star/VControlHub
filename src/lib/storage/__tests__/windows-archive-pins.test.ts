import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pinLocalArchiveDirectory, pinWindowsArchivePath } from "@/lib/storage/open-local-file";

describe.runIf(process.platform === "win32")("R3 Opus Half A: Windows archive pins", () => {
  it("keeps the pinned chain fixed without blocking renames into its folders", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vch-r3-pin-"));
    const sub = path.join(root, "sub");
    try {
      await mkdir(sub);
      const pinned = await pinLocalArchiveDirectory(root, "sub");
      try {
        // Saves, uploads and moves publish by renaming into a folder, which opens that folder for writing.
        await writeFile(path.join(root, "upload.tmp"), "a");
        await expect(rename(path.join(root, "upload.tmp"), path.join(root, "upload.txt"))).resolves.toBeUndefined();
        await writeFile(path.join(sub, "edit.tmp"), "b");
        await expect(rename(path.join(sub, "edit.tmp"), path.join(sub, "edit.txt"))).resolves.toBeUndefined();
        // The pinned components themselves can still be neither renamed nor replaced.
        await expect(rename(sub, path.join(root, "moved"))).rejects.toMatchObject({ code: expect.stringMatching(/EBUSY|EPERM|EACCES/) });
        await mkdir(path.join(root, "decoy"));
        await expect(rename(path.join(root, "decoy"), sub)).rejects.toMatchObject({ code: expect.stringMatching(/EBUSY|EPERM|EACCES/) });
      } finally {
        await pinned.close();
      }

      await writeFile(path.join(sub, "a.7z"), "archive");
      const archive = await pinWindowsArchivePath(root, "sub/a.7z", true);
      try {
        await writeFile(path.join(sub, "next.tmp"), "c");
        await expect(rename(path.join(sub, "next.tmp"), path.join(sub, "next.txt"))).resolves.toBeUndefined();
        await expect(rename(path.join(sub, "a.7z"), path.join(sub, "b.7z"))).rejects.toMatchObject({ code: expect.stringMatching(/EBUSY|EPERM|EACCES/) });
        await expect(writeFile(path.join(sub, "a.7z"), "swapped")).rejects.toMatchObject({ code: expect.stringMatching(/EBUSY|EPERM|EACCES/) });
      } finally {
        await archive.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
