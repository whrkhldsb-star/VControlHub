// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { S3Client } from "@/lib/storage/offsite/s3-client";

const mocks = vi.hoisted(() => ({ dir: vi.fn(), stream: vi.fn(), pinned: vi.fn() }));
vi.mock("@/lib/security/pinned-fetch", () => ({ fetchWithPinnedDns: mocks.pinned }));

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "webdav-reserve-")); mocks.dir.mockReturnValue(dir); });
afterEach(async () => { vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); });

it("keeps the pinned offsite transport after a framework replaces global fetch", async () => {
  const wrapped = vi.fn();
  vi.stubGlobal("fetch", wrapped);
  mocks.pinned.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const client = new S3Client({ endpoint: "https://backup.example", region: "test", bucket: "backups", accessKeyId: "test", secretAccessKey: "test" });
  await expect(client.headObject("item")).resolves.toBeNull();
  expect(mocks.pinned).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: "HEAD" }), { allowPrivateAddress: true, allowLoopbackAddress: false });
  expect(wrapped).not.toHaveBeenCalled();
});
