import { beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";

import { ForbiddenError, NotFoundError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  withRateLimit: vi.fn(), resolveShareToken: vi.fn(), authorizeShareDownload: vi.fn(), releaseShareQuotaClaim: vi.fn(),
  assertShareStillAt: vi.fn(), recordShareDownload: vi.fn(), assertShareTargetNotDeleted: vi.fn(), streamStorageFile: vi.fn(),
  transcode: vi.fn(), readRange: vi.fn(), traffic: vi.fn(),
}));
vi.mock("@/lib/storage/video-transcode", () => ({ VIDEO_SEGMENT_SECONDS: 8, transcodeVideo: mocks.transcode }));
vi.mock("@/lib/share-link/child-path", () => ({
  resolveSharedChildPath: async (_token: string, file: string) => file ? "docs/" + file : null,
}));
vi.mock("@/lib/storage/agent-file-client", () => ({
  createRemoteStorageClient: () => ({
    stat: async () => ({ size: 10, isDirectory: false, etag: '"version"' }), stream: mocks.readRange,
  }),
}));
vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => async () => {} }));
vi.mock("@/lib/share-link/access-logs", async original => ({
  ...await original<typeof import("@/lib/share-link/access-logs")>(),
  recordShareTraffic: mocks.traffic,
}));
vi.mock("@/lib/http/rate-limit-presets", async (original) => ({ ...((await original()) as Record<string, unknown>), withRateLimit: mocks.withRateLimit }));
vi.mock("@/lib/share-link/service", async (original) => ({
  ...((await original()) as Record<string, unknown>),
  resolveShareToken: mocks.resolveShareToken, authorizeShareDownload: mocks.authorizeShareDownload,
  assertShareStillAt: mocks.assertShareStillAt, recordShareDownload: mocks.recordShareDownload,
  releaseShareQuotaClaim: mocks.releaseShareQuotaClaim, assertShareTargetNotDeleted: mocks.assertShareTargetNotDeleted,
}));
vi.mock("@/lib/storage/file-content", async (original) => ({ ...((await original()) as Record<string, unknown>), streamStorageFile: mocks.streamStorageFile }));

const route = await import("../[token]/route");
const childRoute = await import("../[token]/files/route");
const TOKEN = "share-token-0123456789";
const get = (query = "", headers: Record<string, string> = {}) => route.GET(new Request(`http://local/api/share/${TOKEN}${query}`, { headers }), { params: Promise.resolve({ token: TOKEN }) });
const post = (body: unknown) => route.POST(new Request(`http://local/api/share/${TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ token: TOKEN }) });
const webdavNode = { id: "node_1", driver: "WEBDAV", basePath: "/", name: "dav" };
const fileShare = { id: "sh_1", name: "a.txt", path: "docs/a.txt", entryType: "FILE", storageNodeId: "node_1", storageNode: webdavNode };
const dirShare = { ...fileShare, name: "docs", path: "docs", entryType: "DIRECTORY" };

describe("/api/share/[token]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.withRateLimit.mockResolvedValue({ allowed: true, retryAfterMs: 0 });
    mocks.resolveShareToken.mockResolvedValue(fileShare);
    mocks.assertShareTargetNotDeleted.mockResolvedValue(undefined);
    mocks.authorizeShareDownload.mockResolvedValue({ id: "sh_1" });
    mocks.streamStorageFile.mockResolvedValue({ stream: Readable.from([Buffer.from("hello")]), close: vi.fn() });
  });

  it("rejects short tokens and rate-limited callers before touching the share", async () => {
    expect((await route.GET(new Request("http://local/api/share/abc"), { params: Promise.resolve({ token: "abc" }) })).status).toBe(400);
    mocks.withRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterMs: 1000 });
    expect((await get()).status).toBe(429);
    expect(mocks.resolveShareToken).not.toHaveBeenCalled();
  });

  it("maps resolve failures to 403 for a wrong password and 404 for everything else", async () => {
    mocks.resolveShareToken.mockRejectedValueOnce(new ForbiddenError("password"));
    expect((await get("", { "x-share-password": "nope" })).status).toBe(403);
    // Only the per-token limiter goes through withRateLimit; password guesses are
    // keyed directly on share + client address (see checkSharePasswordRateLimit).
    expect(mocks.withRateLimit).toHaveBeenCalledTimes(1);
    mocks.resolveShareToken.mockRejectedValueOnce(new NotFoundError("expired"));
    expect((await get()).status).toBe(404);
  });

  it("streams a shared file from a WebDAV node and keeps the quota claim", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("content-disposition")).toContain("a.txt");
    expect(mocks.streamStorageFile).toHaveBeenCalledWith(webdavNode, "docs/a.txt");
    expect(mocks.releaseShareQuotaClaim).not.toHaveBeenCalled();
    expect(mocks.recordShareDownload).toHaveBeenCalledTimes(1);
  });

  it.each(["low", "720p"])("counts one %s viewing, measures the playlist and segment, and authorizes every request", async quality => {
    const share = { ...dirShare, maxDownloads: 1, accessCount: 0 };
    mocks.resolveShareToken.mockResolvedValue(share);
    mocks.readRange.mockImplementation(async (_path, range) =>
      new Response("0123456789".slice(range.start, range.end + 1)).body);
    mocks.transcode.mockImplementation(async ({ url, segment }) => {
      const seek = await fetch(url, { headers: { Range: "bytes=2-4" } });
      if (seek.status !== 206 || await seek.text() !== "234") throw new Error("Invalid video seek");
      return segment === null ? 15 : Buffer.from("fragment");
    });

    const child = (query: string, headers: Record<string, string> = {}) => childRoute.GET(
      new Request(`http://local/api/share/${TOKEN}/files${query}`, { headers }), { params: Promise.resolve({ token: TOKEN }) });
    const manifest = await child(`?inline=1&file=clip.mp4&quality=${quality}&path=other.mp4`);
    expect(manifest.headers.get("content-type")).toContain("mpegurl");
    const playlist = await manifest.text();
    expect(playlist).toContain("file=clip.mp4");
    expect(playlist).not.toMatch(/path=|docs|other\.mp4/);
    const segment = playlist.split("\n").find(line => line.endsWith("&segment=0"))!;
    expect(new URLSearchParams(segment).get("quality")).toBe(quality);
    const cookie = manifest.headers.getSetCookie()[0]!.split(";")[0]!;
    mocks.resolveShareToken.mockResolvedValue({ ...share, accessCount: 1 });
    expect((await child(segment)).status).toBe(404);
    const part = await child(segment, { cookie });
    expect(part.headers.get("content-type")).toBe("video/mp2t");
    expect(await part.text()).toBe("fragment");
    mocks.resolveShareToken.mockRejectedValueOnce(new NotFoundError("revoked"));
    expect((await child(segment, { cookie })).status).toBe(404);
    expect(mocks.transcode).toHaveBeenCalledTimes(2);
    expect(mocks.recordShareDownload).toHaveBeenCalledOnce();
    expect(mocks.traffic.mock.calls.map(([event]) => event.bytesSent)).toEqual([BigInt(Buffer.byteLength(playlist)), BigInt(8)]);
    expect(mocks.readRange).toHaveBeenCalledWith("docs/clip.mp4", { start: 2, end: 4 }, 10, '"version"');
  });

  it("keeps preview-only video inline and refuses invalid targets before the decoder runs", async () => {
    mocks.resolveShareToken.mockResolvedValue({ ...dirShare, permissionLevel: "preview" });
    const query = "?quality=low&path=docs%2Fclip.mp4";
    expect((await get(query)).status).toBe(403);
    expect((await get("?archive=1&inline=1")).status).toBe(403);
    expect((await get("?inline=1&path=docs%2Farchive.zip")).status).toBe(403);
    expect((await get("?quality=low&inline=1&path=other%2Fclip.mp4")).status).toBe(403);
    mocks.assertShareTargetNotDeleted.mockRejectedValueOnce(new NotFoundError("recycled"));
    expect((await get(query + "&inline=1")).status).toBe(404);
    expect(mocks.readRange).not.toHaveBeenCalled();
    expect(mocks.transcode).not.toHaveBeenCalled();
    expect(mocks.streamStorageFile).not.toHaveBeenCalled();
    expect(mocks.recordShareDownload).not.toHaveBeenCalled();
  });

  it("serves preview-only originals and data saver playlists without spending a download or granting a pass", async () => {
    mocks.resolveShareToken.mockResolvedValue({ ...dirShare, permissionLevel: "preview" });
    const path = "?inline=1&path=docs%2Fclip.mp4";
    const original = await get(path);
    expect(original.status).toBe(200);
    expect(original.headers.get("content-disposition")).toMatch(/^inline/);
    expect(original.headers.has("set-cookie")).toBe(false);
    expect(await original.text()).toBe("hello");
    mocks.readRange.mockImplementationOnce(async () => new Response("0123456789").body);
    mocks.transcode.mockResolvedValueOnce(16);
    const playlist = await get(path + "&quality=low");
    expect(playlist.status).toBe(200);
    expect(await playlist.text()).toContain("#EXTM3U");
    expect(playlist.headers.has("set-cookie")).toBe(false);
    expect(mocks.recordShareDownload).not.toHaveBeenCalled();
  });

  it("does not claim quota when a directory share is misused", async () => {
    mocks.resolveShareToken.mockResolvedValue(dirShare);
    expect((await get()).status).toBe(400);
    expect((await get("?path=other/secret.txt")).status).toBe(403);
    expect((await get("?path=../../etc/passwd")).status).toBe(400);
    expect((await get("?archive=1")).status).toBe(400);
    expect(mocks.releaseShareQuotaClaim).not.toHaveBeenCalled();
    expect(mocks.recordShareDownload).not.toHaveBeenCalled();
    expect(mocks.streamStorageFile).not.toHaveBeenCalled();
  });

  it("answers a malformed query with 400 before claiming a download", async () => {
    mocks.resolveShareToken.mockResolvedValue(fileShare);
    for (const query of ["?path=", "?path=%20", "?path=a&path=b"]) {
      mocks.releaseShareQuotaClaim.mockClear();
      expect((await get(query)).status).toBe(400);
      expect(mocks.recordShareDownload).not.toHaveBeenCalled();
    }
    expect(mocks.streamStorageFile).not.toHaveBeenCalled();
  });

  it("serves a child of a directory share and 404s a target that was since deleted", async () => {
    mocks.resolveShareToken.mockResolvedValue(dirShare);
    const res = await get("?path=docs/b.txt");
    expect(res.status).toBe(200);
    expect(mocks.streamStorageFile).toHaveBeenCalledWith(webdavNode, "docs/b.txt");
    mocks.assertShareTargetNotDeleted.mockRejectedValueOnce(new Error("deleted"));
    expect((await get("?path=docs/b.txt")).status).toBe(404);
    expect(mocks.recordShareDownload).toHaveBeenCalledTimes(1);
  });

  it("keeps the granted Windows directory spelling when checking a case variant of a binned child", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      mocks.resolveShareToken.mockResolvedValueOnce({ ...dirShare, path: "Docs", storageNode: { driver: "LOCAL", basePath: "C:/Shared" } });
      mocks.assertShareTargetNotDeleted.mockRejectedValueOnce(new Error("deleted"));
      expect((await get("?path=dOcS/OLD/file.txt")).status).toBe(404);
      expect(mocks.assertShareTargetNotDeleted).toHaveBeenCalledWith("node_1", "Docs/OLD/file.txt", "LOCAL", true);
      expect(mocks.recordShareDownload).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it("exchanges a password for a download-ticket cookie and never leaks it on failure", async () => {
    const ok = await post({ password: "s3cret" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(mocks.authorizeShareDownload).toHaveBeenCalledWith(TOKEN, "s3cret", expect.any(Object));
    expect((await post({})).status).toBe(400);
    mocks.authorizeShareDownload.mockRejectedValueOnce(new ForbiddenError("wrong"));
    const denied = await post({ password: "wrong" });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("set-cookie")).toBeNull();
  });
});
