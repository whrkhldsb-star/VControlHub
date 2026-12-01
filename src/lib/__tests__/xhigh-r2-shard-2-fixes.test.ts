// @vitest-environment node
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openRepresentation, __getWebDavSnapshotMetricsForTest } from "@/lib/webdav/representation";
import { S3Client } from "@/lib/storage/offsite/s3-client";

const mocks = vi.hoisted(() => ({ dir: vi.fn(), stream: vi.fn(), pinned: vi.fn() }));
vi.mock("@/lib/runtime/work-dirs", () => ({ uploadTmpDir: mocks.dir }));
vi.mock("@/lib/storage/file-content", () => ({ streamStorageFile: mocks.stream }));
vi.mock("@/lib/upload/service", () => ({ assertUploadDiskReserve: vi.fn() }));
vi.mock("@/lib/security/pinned-fetch", () => ({ fetchWithPinnedDns: mocks.pinned }));

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "webdav-reserve-")); mocks.dir.mockReturnValue(dir); });
afterEach(async () => { vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); });
const node = { id: "node", driver: "SFTP", teamId: "team", basePath: "/", server: null, host: null, port: null, username: null, hostKeySha256: null };

it("returns a snapshot slot if its staging directory cannot be created", async () => {
  const file = path.join(dir, "file");
  await writeFile(file, "regular file");
  mocks.dir.mockReturnValue(file);
  await expect(openRepresentation(node, "a")).rejects.toThrow();
  expect(__getWebDavSnapshotMetricsForTest()).toEqual({ activeSnapshots: 0, reservedSnapshotBytes: 0 });
});

it("releases temporary space and the slot when a completed remote stream fails to close", async () => {
  const close = vi.fn(() => { throw Error("remote close failed"); });
  mocks.stream.mockResolvedValueOnce({ stream: Readable.from([Buffer.from("a")]), size: 1, close });
  await expect(openRepresentation(node, "a")).rejects.toThrow("remote close failed");
  expect(close).toHaveBeenCalledTimes(1);
  expect(await readdir(dir)).toEqual([]);
  expect(__getWebDavSnapshotMetricsForTest()).toEqual({ activeSnapshots: 0, reservedSnapshotBytes: 0 });
});

it("keeps the pinned offsite transport after a framework replaces global fetch", async () => {
  const wrapped = vi.fn();
  vi.stubGlobal("fetch", wrapped);
  mocks.pinned.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const client = new S3Client({ endpoint: "https://backup.example", region: "test", bucket: "backups", accessKeyId: "test", secretAccessKey: "test" });
  await expect(client.headObject("item")).resolves.toBeNull();
  expect(mocks.pinned).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: "HEAD" }), { allowPrivateAddress: true, allowLoopbackAddress: false });
  expect(wrapped).not.toHaveBeenCalled();
});
