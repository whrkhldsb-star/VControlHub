// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { offsiteDestination, S3Client } from "@/lib/offsite";
import * as settings from "@/lib/settings/offsite";
import { parseConfigFromMap } from "@/lib/settings/offsite-schema";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { listRecoveryPoints } from "../recovery-points";
import * as artifacts from "../vps-backup-artifacts";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("server recovery points (PostgreSQL)", () => {
  const teamId = "points-" + randomUUID();
  const session = { userId: teamId, roles: ["operator" as const], currentTeamId: teamId };
  const serverId = (n: number) => teamId + "-" + String(n).padStart(2, "0");
  const backup = { status: "COMPLETED", backupType: "full", checksumSha256: "a".repeat(64), fileSize: "64" };
  let root: string;
  beforeAll(async () => {
    assertDisposableTestDatabase();
    root = await mkdtemp(join(tmpdir(), "vch-points-"));
    await writeFile(join(root, "intact"), Buffer.alloc(64));
    await writeFile(join(root, "short"), Buffer.alloc(48));
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.create({ data: { id: teamId, username: teamId, passwordHash: "not-a-login-hash" } });
    await prisma.server.createMany({ data: Array.from({ length: 13 }, (_, i) => ({
      id: serverId(i), name: serverId(i), host: "node.invalid", username: "root", teamId: i === 12 ? null : teamId,
    })) });
    await prisma.userServerAccess.create({ data: { userId: teamId, serverId: serverId(11), canRead: false } });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("seeks past a batch of missing files and includes servers without backups", async () => {
    const resolve = vi.spyOn(artifacts, "resolveVpsBackupFilePath").mockImplementation(path => join(root, path));
    const id = teamId + "-valid";
    const local = { ...backup, serverId: serverId(0) };
    await prisma.vpsBackupRecord.createMany({ data: [
      { ...local, id, localPath: "intact", completedAt: new Date(100) },
      ...Array.from({ length: 9 }, (_, i) => ({ ...local, localPath: i ? "missing" : "short", completedAt: new Date(200 + i) })),
      { ...local, localPath: "intact", status: "FAILED" },
      { ...local, localPath: "intact", checksumSha256: null },
    ] });
    const first = await listRecoveryPoints(session, 1);
    expect(first.hasMore).toBe(true);
    expect(resolve).toHaveBeenCalledWith("intact");
    expect(first.rows).toHaveLength(10);
    expect(first.rows[0]).toMatchObject({ id: serverId(0), point: { recordId: id, source: "local" } });
    expect(first.rows[1]).toMatchObject({ id: serverId(1), point: null, incomplete: false });
    const last = await listRecoveryPoints(session, 2);
    expect(last.hasMore).toBe(false);
    expect(last.rows.map(row => row.id)).toEqual([serverId(10)]);
  });

  it("checks the bound offsite version and distinguishes an outage from an absent copy", async () => {
    const config = parseConfigFromMap({
      "offsite.enabled": "true", "offsite.endpoint": "https://example.invalid", "offsite.bucket": "backups",
      "offsite.region": "us-east-1", "offsite.pathPrefix": "backups", "offsite.accessKeyId": "test", "offsite.secretAccessKey": "test",
    });
    vi.spyOn(settings, "loadOffsiteConfig").mockResolvedValue(config);
    const head = vi.spyOn(S3Client.prototype, "headObject").mockImplementation(async key => {
      if (key === "outage") throw new Error("unavailable");
      return {
        size: key === "short" ? 63 : 64, versionId: key === "replacement" ? "replacement" : "v1",
        etag: "etag", lastModified: "", contentType: "application/gzip", checksumSha256: key === "corrupt" ? "b".repeat(64) : null,
      };
    });
    await prisma.vpsBackupRecord.createMany({ data: ["v1", "replacement", "outage", "other", "short", "corrupt", "legacy"].map((key, i) => ({
      ...backup, serverId: serverId(i + 1), offsiteVersionId: "v1", offsiteKey: key, offsiteSize: key === "legacy" ? null : "64",
      offsiteDestination: key === "other" ? "other" : offsiteDestination(config),
    })) });
    const { rows } = await listRecoveryPoints(session, 1);
    expect(head).toHaveBeenCalledWith("v1", "v1");
    expect(head).not.toHaveBeenCalledWith("other", "v1");
    expect(rows[1]).toMatchObject({ point: { source: "offsite" } });
    expect(rows[2]).toMatchObject({ point: null, incomplete: false });
    expect(rows[3]).toMatchObject({ point: null, incomplete: true });
    expect(rows[4]).toMatchObject({ point: null, incomplete: false });
    expect(rows[5]).toMatchObject({ point: null, incomplete: false });
    expect(rows[6]).toMatchObject({ point: null, incomplete: false });
    expect(rows[7]).toMatchObject({ point: { source: "offsite" } });
  });
});
