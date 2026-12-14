// @vitest-environment node
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openRepresentation, __getWebDavSnapshotMetricsForTest } from "@/lib/webdav/representation";

const mocks = vi.hoisted(() => ({ dir: vi.fn(), stream: vi.fn(), remoteStat: vi.fn(), remoteStream: vi.fn() }));
vi.mock("@/lib/runtime/work-dirs", () => ({ uploadTmpDir: mocks.dir }));
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage")>(),
  streamStorageFile: mocks.stream,
  createRemoteStorageClient: () => ({ stat: mocks.remoteStat, stream: mocks.remoteStream }),
  assertUploadDiskReserve: vi.fn(),
}));

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "webdav-reserve-")); mocks.dir.mockReturnValue(dir); });
afterEach(async () => { vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); });
const node = { id: "node", driver: "SFTP", teamId: "team", basePath: "/", server: null, host: null, port: null, username: null, hostKeySha256: null };

it.each(["WEBDAV", "AGENT"])("uses a pinned %s revision without reserving a snapshot", async (driver) => {
  mocks.remoteStat.mockResolvedValueOnce({ size: 1, etag: "revision" });
  const opened = await openRepresentation({ ...node, driver }, "a");
  try {
    expect(opened).toMatchObject({ strongForRange: true, backingVersion: "revision" });
    expect(__getWebDavSnapshotMetricsForTest()).toEqual({ activeSnapshots: 0, reservedSnapshotBytes: 0 });
  } finally { await opened.close(); }
});

it.each([
  { driver: "SFTP", backingVersion: "1:0", lastModified: undefined, strongForRange: false },
  { driver: "WEBDAV", backingVersion: undefined, lastModified: new Date(1000), strongForRange: false },
  { driver: "WEBDAV", backingVersion: undefined, lastModified: undefined, strongForRange: true },
])("selects the $driver snapshot validator when the stream omits mtime (strong=$strongForRange)", async ({
  driver, backingVersion, lastModified, strongForRange,
}) => {
  mocks.remoteStat.mockResolvedValue({ size: 1, lastModifiedMs: lastModified?.getTime() });
  mocks.stream.mockResolvedValueOnce({ stream: Readable.from([Buffer.from("a")]), size: 1, close: vi.fn() });
  const opened = await openRepresentation({ ...node, driver }, "a");
  try {
    expect(opened).toMatchObject({ strongForRange, backingVersion, lastModified });
    expect(opened.etag).toMatch(strongForRange ? /^"[a-f0-9]{64}"$/ : /^W\//);
  } finally { await opened.close(); }
});

it("measures an unknown-length WebDAV revision before serving a range", async () => {
  mocks.remoteStat.mockResolvedValueOnce({ size: null, etag: '"version"' });
  mocks.remoteStream.mockResolvedValueOnce(new Response("data").body);
  const opened = await openRepresentation({ ...node, driver: "WEBDAV" }, "a");
  try {
    expect(mocks.remoteStream).toHaveBeenCalledWith("a", undefined, undefined, '"version"');
    expect(opened).toMatchObject({ size: 4, strongForRange: true, backingVersion: '"version"' });
    expect(__getWebDavSnapshotMetricsForTest()).toEqual({ activeSnapshots: 0, reservedSnapshotBytes: 4 });
    const stream = await opened.stream({ start: 1, end: 2 });
    expect(await new Response(Readable.toWeb(stream) as ReadableStream).text()).toBe("at");
  } finally {
    await opened.close();
  }
  expect(__getWebDavSnapshotMetricsForTest()).toEqual({ activeSnapshots: 0, reservedSnapshotBytes: 0 });
  expect(await readdir(dir)).toEqual([]);
});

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
