// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222031000_upload_sessions_before_immutable_chunks";

/**
 * Upload sessions started before 2026-11-21 kept chunks the manifest does not list. The migration marks such a chunk
 * of an unfinished session missing again, so the browser sends it once more on resume.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("upload sessions started before immutable chunks", () => {
  const userId = "w5c-upload-" + randomUUID();
  // The statement runs over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { media_upload_sessions: `"userId" = '${userId}'` });
  const received = async () => Object.fromEntries((await prisma.mediaUploadSession.findMany({ where: { userId }, orderBy: { filename: "asc" } }))
    .map(row => [row.filename, row.receivedChunks]));
  const ref = { version: randomUUID(), sha256: "a".repeat(64) };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "fixture" } });
  });
  afterAll(async () => {
    await prisma.mediaUploadSession.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it("marks the chunks the manifest does not list missing again, in unfinished sessions only", async () => {
    const session = (filename: string, status: "PENDING" | "UPLOADING" | "FINALIZING" | "COMPLETED", receivedChunks: number[], recoveryMetadata?: object) => ({
      userId, filename, status, receivedChunks, mimeType: "application/octet-stream", totalSize: BigInt(4), chunkSize: 1, totalChunks: 4,
      expiresAt: new Date(Date.now() + 3_600_000), ...(recoveryMetadata ? { recoveryMetadata } : {}),
    });
    await prisma.mediaUploadSession.createMany({ data: [
      // Started before the upgrade, resumed after it: chunk 1 came in under the current release.
      session("a-mixed", "UPLOADING", [0, 1, 2], { chunkVersions: { 1: ref } }),
      session("b-all-old", "UPLOADING", [0, 1]),
      session("c-current", "UPLOADING", [0], { chunkVersions: { 0: ref } }),
      session("d-pending", "PENDING", []),
      // A finalization the hub was stopped in becomes a review case at start; it never reads these chunks again.
      session("e-finalizing", "FINALIZING", [0, 1, 2, 3]),
      session("f-completed", "COMPLETED", [0, 1, 2, 3]),
    ] });

    await migrate();
    const migrated = await received();
    expect(migrated).toEqual({
      "a-mixed": [1], "b-all-old": [], "c-current": [0], "d-pending": [], "e-finalizing": [0, 1, 2, 3], "f-completed": [0, 1, 2, 3],
    });
    await migrate();
    expect(await received()).toEqual(migrated);
  });
});
