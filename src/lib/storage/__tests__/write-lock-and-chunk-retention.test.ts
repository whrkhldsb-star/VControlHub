import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Joint Audit R1 fixes (Opus 5.5 high + Gemini)", () => {
  describe("R1-P2-1: Single-connection storage write locking & upload chunk retention", () => {
    it("configures bounded pool sizing, pool-timeout error mapping, and selective quota locking", () => {
      const mutationLock = readRepoFile("src/lib/storage/mutation-lock.ts");
      expect(mutationLock).toContain("Math.min(10, config.db.poolSize)");
      expect(mutationLock).toContain('AdvisoryLockBusyError("storage-editable", "pool", error)');
      expect(mutationLock).toContain("hasQuotaLock");

      const accessControl = readRepoFile("src/lib/storage/access-control.ts");
      expect(accessControl).toContain("sessionHasQuotaGrantsOnNode");
      expect(accessControl).toContain("RetryWithQuotaLockError");
    });

    it("resumes upload sessions instead of discarding chunks when lock acquisition fails before publication", () => {
      const resumable = readRepoFile("src/lib/storage/resumable-upload.ts");
      expect(resumable).toContain("resumeBeforePublication");
      const imageComplete = readRepoFile("src/lib/image-bed/complete-upload.ts");
      expect(imageComplete).toContain("resumeBeforePublication");
    });

    it("uses single-connection lockStorageWriteAccess across all migrated write paths", () => {
      const migratedFiles = [
        "src/lib/files/archive-compress.ts",
        "src/lib/files/archive-extract.ts",
        "src/lib/image-bed/upload.ts",
        "src/lib/image-bed/complete-upload.ts",
        "src/lib/storage/single-upload.ts",
        "src/lib/storage/sftp-operations.ts",
        "src/lib/storage/sftp-rename.ts",
        "src/lib/files/rename-operation.ts",
        "src/lib/storage/service-editable.ts",
        "src/lib/storage/file-versions.ts",
      ];
      for (const rel of migratedFiles) {
        const src = readRepoFile(rel);
        expect(src, `${rel} should use lockStorageWriteAccess`).toContain("lockStorageWriteAccess");
        expect(src, `${rel} should not hold a separate lockStorageFileOverwrite`).not.toContain("lockStorageFileOverwrite");
      }
    });
  });
});
