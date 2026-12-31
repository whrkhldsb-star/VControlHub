import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { customerSession, routeSession } from "@/test/route-session-mock";

vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: async () => async () => undefined }));
vi.mock("@/lib/auth/api-session", async () => {
  const { NextResponse } = await import("next/server");
  const unauthenticated = () => NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  return {
    getApiSession: vi.fn(async () => routeSession.current),
    requireApiSession: vi.fn(async () => routeSession.current ?? unauthenticated()),
    isSessionPayload: (value: unknown) => !(value instanceof Response),
  };
});
vi.mock("@/lib/http/rate-limit-presets", () => ({
  GENERAL_WRITE_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  GENERAL_READ_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  UPLOAD_CHUNK_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  AGENT_POLL_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  rateLimitResponse: vi.fn(() => new Response("rate limited", { status: 429 })),
}));

const dir = mkdtempSync(path.join(tmpdir(), "vps-backup-"));
writeFileSync(path.join(dir, "full.tar.gz"), "gzip-bytes");
const mocks = vi.hoisted(() => ({
  assertServerTeamAccess: vi.fn(), recordFindFirst: vi.fn(), resolveVpsBackupFilePath: vi.fn(),
  loadOffsiteConfig: vi.fn(async () => ({ enabled: false })),
}));
vi.mock("@/lib/server/team-access", () => ({ assertServerTeamAccess: mocks.assertServerTeamAccess }));
vi.mock("@/lib/db", () => ({ prisma: { vpsBackupRecord: { findFirst: mocks.recordFindFirst } } }));
vi.mock("@/lib/backup/vps-backup-service", () => ({ resolveVpsBackupFilePath: mocks.resolveVpsBackupFilePath }));
vi.mock("@/lib/offsite/schema", () => ({ validateOffsiteConfigForUse: vi.fn(() => []) }));
vi.mock("@/lib/settings/offsite", () => ({ loadOffsiteConfig: mocks.loadOffsiteConfig }));

const route = await import("../records/[recordId]/download/route");
const get = () => route.GET(new Request("http://local/x"), { params: Promise.resolve({ id: "srv_1", recordId: "rec_1" }) });

describe("GET /api/servers/[id]/vps-backup/records/[recordId]/download", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = customerSession(["server:ssh", "server:sftp:unrestricted"]);
    mocks.assertServerTeamAccess.mockResolvedValue({ ok: true });
    mocks.recordFindFirst.mockResolvedValue({ id: "rec_1", localPath: "full.tar.gz", backupType: "FULL", status: "COMPLETED", offsiteKey: null });
    mocks.resolveVpsBackupFilePath.mockImplementation((p: string) => path.join(dir, p));
  });

  it("needs server:ssh and file-read access to that server", async () => {
    // Not backup:read: that one is platform-only, a customer could never download its VPS backups.
    routeSession.current = customerSession(["server:read"]);
    expect((await get()).status).toBe(403);
    routeSession.current = customerSession(["server:ssh"]);
    expect((await get()).status).toBe(403);
    expect(mocks.recordFindFirst).not.toHaveBeenCalled();
    routeSession.current = customerSession(["server:ssh", "server:sftp:unrestricted"]);
    mocks.assertServerTeamAccess.mockResolvedValueOnce({ ok: false, response: new Response("no", { status: 404 }) });
    expect((await get()).status).toBe(404);
    expect(mocks.assertServerTeamAccess).toHaveBeenLastCalledWith(expect.anything(), "srv_1", "fileRead");
  });

  it("streams a completed record of this server as a gzip attachment", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("content-disposition")).toContain("FULL-rec_1.tar.gz");
    expect(res.headers.get("content-length")).toBe("10");
    expect(await res.text()).toBe("gzip-bytes");
    expect(mocks.recordFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "rec_1", serverId: "srv_1" } }));
  });

  it("names a database dump .sql.gz and every other preset .tar.gz", async () => {
    // The mysql and postgres presets pipe a dump through gzip; saved as
    // .tar.gz the download would not open as the archive its name promises.
    for (const [backupType, name] of [
      ["mysql", "mysql-rec_1.sql.gz"],
      ["postgres", "postgres-rec_1.sql.gz"],
      ["nginx-config", "nginx-config-rec_1.tar.gz"],
      ["docker-volumes", "docker-volumes-rec_1.tar.gz"],
      ["website-files", "website-files-rec_1.tar.gz"],
      ["custom", "custom-rec_1.tar.gz"],
    ]) {
      mocks.recordFindFirst.mockResolvedValueOnce({ id: "rec_1", localPath: "full.tar.gz", backupType, status: "COMPLETED", offsiteKey: null });
      const res = await get();
      expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${name}"`);
      await res.body?.cancel();
    }
  });

  // The upgrade records no version for receipts that stored the store's "null" version, so a receipt has a real id or none.
  it.each([null, "v1"])("checks the GET response before serving offsite version %s", async offsiteVersionId => {
    const checksumSha256 = "a".repeat(64);
    const config = { enabled: true, provider: "s3", endpoint: "https://backup.example", region: "us-east-1", bucket: "backup",
      accessKeyId: "key", secretAccessKey: "secret", fetchImpl: vi.fn() };
    const record = {
      // The local path exists but its length no longer matches the backup.
      localPath: "full.tar.gz", fileSize: "7", backupType: "FULL", status: "COMPLETED", checksumSha256, offsiteKey: "rec_1.tar.gz",
      offsiteDestination: JSON.stringify([config.provider, config.endpoint, config.region, config.bucket]),
      offsiteVersionId, offsiteSize: "7", offsiteUploadedAt: new Date("2026-01-01T00:00:01Z"),
    };
    mocks.recordFindFirst.mockResolvedValue(record);
    const original = {
      etag: '"original"', "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT", "content-length": "7",
      "x-amz-version-id": offsiteVersionId ?? "null",
    };
    for (const changed of [
      { "x-amz-version-id": "replacement" }, { "x-amz-meta-sha256": "b".repeat(64) }, { "content-length": "8" },
      ...(offsiteVersionId ? [{ "x-amz-version-id": "null" }] : [{ "last-modified": "Fri, 02 Jan 2026 00:00:00 GMT" }, { etag: "" }]),
    ]) {
      const cancel = vi.fn();
      mocks.loadOffsiteConfig.mockResolvedValueOnce(config);
      const headers = new Headers(original);
      for (const [name, value] of Object.entries(changed)) headers.set(name, value);
      config.fetchImpl.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers }));
      expect((await get()).status).toBe(404);
      expect(cancel).toHaveBeenCalledOnce();
    }
    mocks.recordFindFirst.mockResolvedValueOnce({ ...record, fileSize: "8" });
    mocks.loadOffsiteConfig.mockResolvedValueOnce(config);
    config.fetchImpl.mockResolvedValueOnce(new Response("archive", { headers: original }));
    expect((await get()).status).toBe(404);

    if (offsiteVersionId) mocks.recordFindFirst.mockResolvedValueOnce({ ...record, offsiteSize: null });
    mocks.loadOffsiteConfig.mockResolvedValueOnce(config);
    config.fetchImpl.mockResolvedValueOnce(new Response("archive", { headers: original }));
    const response = await get();
    expect(response.status).toBe(200);
    expect(new URL(config.fetchImpl.mock.lastCall![0]).searchParams.get("versionId")).toBe(offsiteVersionId);
    expect(response.headers.get("x-vch-backup-source")).toBe("offsite");
    expect(await response.text()).toBe("archive");
  });

  it("refuses records that are missing, unfinished or whose file is gone with no offsite copy", async () => {
    mocks.recordFindFirst.mockResolvedValueOnce(null);
    expect((await get()).status).toBe(404);
    mocks.recordFindFirst.mockResolvedValueOnce({ id: "rec_1", localPath: "full.tar.gz", backupType: "FULL", status: "RUNNING", offsiteKey: null });
    expect((await get()).status).toBe(400);
    mocks.recordFindFirst.mockResolvedValueOnce({ id: "rec_1", localPath: "missing.tar.gz", backupType: "FULL", status: "COMPLETED", offsiteKey: null });
    expect((await get()).status).toBe(404);
  });
});
