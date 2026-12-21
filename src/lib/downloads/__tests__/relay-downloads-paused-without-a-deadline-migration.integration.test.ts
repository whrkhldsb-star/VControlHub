// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { relayPauseOver } from "../transfer-manifest";

const MIGRATION = "20261222031200_relay_downloads_paused_without_a_deadline";
const DAY_MS = 24 * 3600_000;

/**
 * A paused relay records when it is given up. Pauses of releases before 2026-11-21, and a pause that a launch record
 * overwrote, recorded none: such a task gets the deadline the hub took from its last write, and keeps its other keys.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("relay downloads paused without a deadline", () => {
  const id = "w5c2-pause-" + randomUUID();
  const migrate = () => applyMigrationSql(MIGRATION, { download_tasks: `"serverId" = '${id}'` });
  const task = (title: string, data: Partial<Prisma.DownloadTaskUncheckedCreateInput>) => prisma.downloadTask.create({ data: {
    id: `${id}-${title}`, serverId: id, url: "https://fixture.invalid/item", targetPath: "/drive", relayMode: true,
    status: "PENDING", aria2Gid: "0123456789abcdef", ...data,
  } });
  const rows = async () => Object.fromEntries((await prisma.downloadTask.findMany({ where: { serverId: id } }))
    .map(row => [row.id.slice(id.length + 1), { status: row.status, transferManifest: row.transferManifest, updatedAt: row.updatedAt }]));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.server.create({ data: { id, name: id, host: "paused-relay.invalid", username: "fixture" } });
  });
  afterAll(async () => {
    await prisma.downloadTask.deleteMany({ where: { serverId: id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("get the deadline their last write implied, keep what else they recorded, and are read by it alone", async () => {
    const recorded = Date.now() + 3600_000;
    await task("a-no-receipt", {});
    await task("b-metadata", { transferManifest: { metadataGid: "fedcba9876543210" } });
    await task("c-launch-overwrote-the-pause", { transferManifest: { phase: "dispatched", deadline: 1 } });
    await task("d-text-deadline", { transferManifest: { pausedUntil: "soon" } });
    // Left alone: a pause that recorded its deadline, a running relay, a queued task without a gid, a finished one.
    await task("e-recorded", { transferManifest: { metadataGid: "fedcba9876543210", pausedUntil: recorded } });
    await task("f-running", { status: "RUNNING", transferManifest: { phase: "dispatched", deadline: 1 } });
    await task("g-queued", { aria2Gid: null });
    await task("h-failed", { status: "FAILED" });
    const before = await rows();

    await migrate();
    const migrated = await rows();
    const implied = (title: string) => before[title]!.updatedAt.getTime() + DAY_MS;
    expect(Object.fromEntries(Object.entries(migrated).map(([title, row]) => [title, row.transferManifest]))).toEqual({
      "a-no-receipt": { pausedUntil: implied("a-no-receipt") },
      "b-metadata": { metadataGid: "fedcba9876543210", pausedUntil: implied("b-metadata") },
      "c-launch-overwrote-the-pause": { phase: "dispatched", deadline: 1, pausedUntil: implied("c-launch-overwrote-the-pause") },
      "d-text-deadline": { pausedUntil: implied("d-text-deadline") },
      "e-recorded": { metadataGid: "fedcba9876543210", pausedUntil: recorded },
      "f-running": { phase: "dispatched", deadline: 1 },
      "g-queued": null,
      "h-failed": null,
    });
    // Each was paused within the last minutes, so a day is left; the hub no longer looks at the last write.
    expect(relayPauseOver(migrated["a-no-receipt"]!.transferManifest)).toBe(false);
    expect(relayPauseOver(migrated["a-no-receipt"]!.transferManifest, implied("a-no-receipt"))).toBe(true);

    await migrate();
    expect(await rows()).toEqual(migrated);
  });
});
