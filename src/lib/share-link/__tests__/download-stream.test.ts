// @vitest-environment node
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { canArchiveShare, openShareResponse } from "../download-stream";
import { fileHeaders } from "../download-response";
import type { ResolvedShare } from "../download-access";

const mocks = vi.hoisted(() => ({ connect: vi.fn(), stat: vi.fn(), stream: vi.fn() }));
vi.mock("@/lib/ssh/client", async () => ({ connectSsh: mocks.connect, usesAgentOnly: (await vi.importActual<typeof import("@/lib/ssh/client-connection")>("@/lib/ssh/client-connection")).usesAgentOnly }));
vi.mock("@/lib/ssh/sftp-credentials", () => ({ resolveStorageSshCredentials: vi.fn(() => ({ password: "test" })) }));
vi.mock("@/lib/storage/remote-containment", () => ({ assertRemotePathContained: async () => "/base/file" }));
vi.mock("@/lib/storage/agent-file-client", () => ({ createRemoteStorageClient: () => ({ stat: mocks.stat, stream: mocks.stream }) }));
vi.mock("@/lib/storage/file-content", () => ({ streamStorageFile: mocks.stream }));
vi.mock("../service", () => ({ assertShareTargetNotDeleted: async () => {} }));

it.each([["talk.opus", "audio/ogg"], ["talk.oga", "audio/ogg"], ["clip.m4v", "video/mp4"], ["clip.ogv", "video/ogg"]])(
  "serves %s with the same inline media type on preview and download links", (fileName, expected) => {
    for (const preview of [true, false]) {
      const headers = fileHeaders({ fileName, inline: true, preview, size: 4, range: { start: 1, end: 2 } });
      expect(headers.get("content-type")).toBe(expected);
      expect(headers.get("content-disposition")).toMatch(/^inline/);
      expect(headers.get("content-security-policy")).toContain("sandbox");
      expect(headers.get("content-range")).toBe("bytes 1-2/4");
    }
  },
);

it("offers archives only for local storage and a matching direct Linux SSH endpoint", async () => {
  const archive = (driver: string, operatingSystem = "LINUX", port = 22) => canArchiveShare({
    driver, basePath: "/base", port, server: { operatingSystem, host: "example.org", port: 22 },
  } as ResolvedShare["storageNode"]);
  expect(archive("LOCAL")).toBe(true);
  expect(archive("WEBDAV")).toBe(false);
  expect(archive("SFTP", "WINDOWS")).toBe(false);
  expect(archive("SFTP", "LINUX", 2222)).toBe(false);
  expect(archive("SFTP")).toBe(true);
  const { resolveStorageSshCredentials } = await import("@/lib/ssh/sftp-credentials");
  vi.mocked(resolveStorageSshCredentials).mockReturnValueOnce({ agentServerId: "agent", host: "host", username: "user", port: 22, connectionType: "SSH_KEY" });
  expect(archive("SFTP")).toBe(false);
});

function download(request: Request, driver = "SFTP", head = false) {
  const share = { storageNodeId: "id", storageNode: { id: "id", basePath: "/base", driver } } as ResolvedShare;
  return openShareResponse(share, request, head, "en", {
    targetPath: "file", wantsArchive: false, inline: false, ignoreCase: false, preview: false,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

function fixture(stall: string) {
  const stream = new PassThrough();
  const channel = {
    end: vi.fn(), close: vi.fn(),
    open: vi.fn((_path, _flags, done) => { if (stall !== "open") done(null, Buffer.from("handle")); }),
    fstat: vi.fn((_handle, done) => { if (stall !== "fstat") done(null, { size: 4, isFile: () => true }); }),
    createReadStream: vi.fn(() => stream),
  };
  const client = {
    end: vi.fn(),
    sftp: vi.fn(done => { if (stall !== "subsystem") done(null, channel); }),
  };
  mocks.connect.mockResolvedValueOnce(client);
  return { client, channel, stream };
}

it.each(["subsystem", "open", "fstat"])("expires a silent %s and never starts a late transfer", async stage => {
  vi.useFakeTimers();
  const { client, channel } = fixture(stage);
  const response = download(new Request("https://site.test/share/test"));
  await vi.advanceTimersByTimeAsync(15_000);
  expect((await response).status).toBe(404);
  if (stage === "subsystem") client.sftp.mock.calls[0]![0](null, channel);
  if (stage === "open") channel.open.mock.calls[0]![2](null, Buffer.from("late handle"));
  if (stage === "fstat") channel.fstat.mock.calls[0]![1](null, { size: 4, isFile: () => true });
  expect(channel.createReadStream).not.toHaveBeenCalled();
  expect(channel.end).toHaveBeenCalledOnce();
  expect(client.end).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("releases the owned channel and transport once when a request and its body are cancelled", async () => {
  const { client, channel, stream } = fixture("");
  const controller = new AbortController();
  const result = await download(new Request("https://site.test/share/test", { signal: controller.signal }));
  expect(result.status).toBe(200);
  controller.abort();
  await result.body?.cancel();
  expect(stream.destroyed).toBe(true);
  expect(channel.end).toHaveBeenCalledOnce();
  expect(client.end).toHaveBeenCalledOnce();
});

it("pins a shared range to the same revision used to determine its bounds", async () => {
  mocks.stat.mockResolvedValueOnce({ size: 4, isDirectory: false, etag: '"current"' });
  mocks.stream.mockResolvedValueOnce(new Response("at").body);
  const response = await download(new Request("https://site.test/share/test", { headers: { range: "bytes=1-2" } }), "WEBDAV");
  expect(response.status).toBe(206);
  expect(response.headers.get("content-range")).toBe("bytes 1-2/4");
  expect(await response.text()).toBe("at");
  expect(mocks.stat).toHaveBeenCalledOnce();
  expect(mocks.stream).toHaveBeenCalledWith("file", { start: 1, end: 2 }, 4, '"current"');
});

it("serves a full share without length or range headers when the provider omits the size", async () => {
  const request = new Request("https://site.test/share/test", { headers: { range: "bytes=1-2" } });
  mocks.stat.mockResolvedValue({ size: null, isDirectory: false });
  mocks.stream.mockResolvedValueOnce(new Response("data").body);
  const head = await download(request, "WEBDAV", true);
  expect(head.headers.has("content-length")).toBe(false);
  expect(head.headers.has("accept-ranges")).toBe(false);
  const response = await download(request, "WEBDAV");
  expect(response.status).toBe(200);
  expect(response.headers.has("content-range")).toBe(false);
  expect(response.headers.has("content-length")).toBe(false);
  expect(await response.text()).toBe("data");
});
