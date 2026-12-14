// @vitest-environment node
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebDavClient, type WebDavTransport } from "../webdav-client";
import { remoteOperations } from "../drivers/remote";
import { encryptWebDavConfig, resolveStorageWebDavCredentials, validateWebDavConfig } from "../webdav-credentials";

const config = { endpoint: "https://dav.example.com/dav/", authType: "basic" as const, username: "alice", password: "secret-password" };
let server: Server;
let origin: string;
let fallbackClosed = false;
const objects = new Map<string, Buffer | null>([["/dav/root", null]]);
const requests: Array<{ method: string; auth?: string; destination?: string }> = [];
const transport: WebDavTransport = async (url, init) => fetch(origin + url.pathname, { ...init, redirect: "manual" });
const client = () => createWebDavClient({ basePath: "/root", webdavConfigEncrypted: encryptWebDavConfig(config) }, { transport });
beforeAll(async () => {
  process.env.ENCRYPTION_KEY = "webdav-fixture-key";
  server = createServer(async (req, res) => {
    const key = decodeURIComponent(req.url!.replace(/\/$/, ""));
    requests.push({ method: req.method!, auth: req.headers.authorization, destination: req.headersDistinct.destination?.[0] });
    if (key.endsWith("/denied")) { res.writeHead(401); res.end("secret-password provider error"); return; }
    if (key.endsWith("/redirect")) { res.writeHead(302, { Location: "http://127.0.0.1/private" }); res.end(); return; }
    if (req.method === "GET" && key.includes("/range-")) {
      if (req.headers.range !== "bytes=3-6" || !(req.headers["accept-encoding"] ?? "").split(",").every((value) => value.trim() === "identity")) { res.writeHead(400); res.end(); return; }
      const mode = key.split("/range-")[1];
      if (mode === "ignored" || mode === "fallback-short") { res.writeHead(200); res.end(mode === "ignored" ? "0123456789" : "01234"); return; }
      if (mode === "fallback-cancel") {
        res.writeHead(200); res.write("0123456");
        req.on("close", () => { fallbackClosed = true; });
        return;
      }
      const contentRange = ({ valid: "bytes 3-6/10", wrong: "bytes 0-3/10", total: "bytes 3-6/11", unknown: "bytes 3-6/*", invalid: "bytes 3-10/10", short: "bytes 3-6/10", long: "bytes 3-6/10" } as Record<string, string>)[mode!];
      res.writeHead(206, contentRange ? { "Content-Range": contentRange } : {});
      res.end(mode === "short" ? "34" : mode === "long" ? "34567" : "3456"); return;
    }
    if (req.method === "PUT") { const chunks = []; for await (const c of req) chunks.push(c); objects.set(key, Buffer.concat(chunks)); res.writeHead(201); }
    else if (req.method === "MKCOL") { objects.set(key, null); res.writeHead(201); }
    else if (!objects.has(key)) res.writeHead(404);
    else if (req.method === "GET") { res.writeHead(200); res.end(objects.get(key)); return; }
    else if (req.method === "DELETE") { objects.delete(key); res.writeHead(204); }
    else if (req.method === "MOVE") { const target = decodeURIComponent(new URL(req.headersDistinct.destination?.[0] ?? 'https://invalid.example/').pathname); objects.set(target, objects.get(key)!); objects.delete(key); res.writeHead(201); }
    else if (req.method === "PROPFIND") {
      const rows = [...objects].filter(([p]) => p === key || (req.headers.depth === "1" && p.startsWith(key + "/") && !p.slice(key.length + 1).includes("/")));
      res.writeHead(207, { "Content-Type": "application/xml" });
      res.end(`<d:multistatus xmlns:d="DAV:">${rows.map(([p, b]) => `<d:response><d:href>${encodeURI(p)}</d:href><d:propstat><d:prop><d:resourcetype>${b === null ? "<d:collection/>" : ""}</d:resourcetype><d:getcontentlength>${b?.length ?? 0}</d:getcontentlength><d:getlastmodified>Sat, 05 Sep 2026 00:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join("")}</d:multistatus>`); return;
    } else res.writeHead(405);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
it("removes the staging object when COPY succeeds but HEAD cannot verify the size", async () => {
  const staged = new Set<string>();
  const methods: string[] = [];
  const dav = createWebDavClient({ basePath: "/root", webdavConfigEncrypted: encryptWebDavConfig(config) }, {
    transport: async (url, init) => {
      methods.push(init.method!);
      if (init.method === "COPY") {
        staged.add(new URL(new Headers(init.headers).get("destination")!).pathname);
        return new Response(null, { status: 201 });
      }
      if (init.method === "PROPFIND") return new Response(
        `<multistatus><response><href>${url.pathname}</href><propstat><prop><resourcetype/></prop>
          <status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`, { status: 207 });
      if (init.method === "HEAD") return new Response(null, { status: 502 });
      if (init.method === "DELETE") staged.delete(url.pathname);
      return new Response(null, { status: 204 });
    },
  });
  await expect(remoteOperations(dav).copy("file", ".vcontrolhub-webdav-test.staged", false)).rejects.toMatchObject({ status: 502 });
  expect(methods).toEqual(["COPY", "PROPFIND", "HEAD", "DELETE"]);
  expect(staged.size).toBe(0);
});

it("keeps a failed content-length property unknown and validates a four-byte GET or HEAD independently", async () => {
  const xml = `<multistatus><response><href>/dav/root/file</href>
    <propstat><prop><resourcetype/><getetag>"v1"</getetag></prop><status>HTTP/1.1 200 OK</status></propstat>
    <propstat><prop><getcontentlength>0</getcontentlength></prop><status>HTTP/1.1 404 Not Found</status></propstat>
    </response></multistatus>`;
  const dav = createWebDavClient({ basePath: "/root", webdavConfigEncrypted: encryptWebDavConfig(config) }, {
    transport: async (_url, init) => {
      if (init.method === "PROPFIND") return new Response(xml, { status: 207 });
      expect(new Headers(init.headers).get("if-match")).toBe('"v1"');
      return new Response(init.method === "HEAD" ? null : "data", { headers: { "content-length": "4", etag: '"v1"' } });
    },
  });
  const file = await dav.stat("file", true);
  expect(file?.size).toBeNull();
  const stream = await dav.stream("file", undefined, file?.size, file?.etag);
  expect(await new Response(stream).text()).toBe("data");
  expect(await dav.stat("file", true, true)).toMatchObject({ size: 4 });
  await expect(dav.stream("file", { start: 0, end: 1 }, file?.size, file?.etag)).rejects.toMatchObject({ status: 502 });
});

afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

describe("WebDAV actual HTTP adapter", () => {
  it.each(["valid", "ignored"])("streams requested bytes with %s provider Range support", async (mode) => {
    expect(await new Response(await client().stream(`range-${mode}`, { start: 3, end: 6 }, 10)).text()).toBe("3456");
  });
  it("cancels an unfinished 200 response once selected bytes arrive", async () => {
    expect(await new Response(await client().stream("range-fallback-cancel", { start: 3, end: 6 }, 10)).text()).toBe("3456");
    await vi.waitFor(() => expect(fallbackClosed).toBe(true));
  });
  it.each(["wrong", "total", "unknown", "invalid", "missing", "short", "long", "fallback-short"])("rejects malformed or inconsistent 206: %s", async (mode) => {
    await expect((async () => new Response(await client().stream(`range-${mode}`, { start: 3, end: 6 }, 10)).text())()).rejects.toThrow(/WebDAV/);
  });
  it("round trips mkdir/write/list/stat/read/stream/rename/delete against local fixture", async () => {
    const dav = client();
    await dav.mkdir("folder");
    await dav.write("folder/hello 中.txt", Buffer.from("hello world"));
    expect(await dav.list("folder")).toMatchObject([{ name: "hello 中.txt", relativePath: "folder/hello 中.txt", size: 11, isDirectory: false }]);
    expect(await dav.stat("folder/hello 中.txt")).toMatchObject({ size: 11 });
    expect((await dav.read("folder/hello 中.txt", 11)).toString()).toBe("hello world");
    await expect(dav.read("folder/hello 中.txt", 5)).rejects.toThrow(/too large/i);
    const stream = await dav.stream("folder/hello 中.txt");
    expect(await new Response(stream).text()).toBe("hello world");
    await dav.rename("folder/hello 中.txt", "folder/moved.txt");
    await dav.delete("folder/moved.txt");
    expect(await dav.stat("folder/moved.txt")).toBeNull();
    expect(requests.some((r) => r.auth === `Basic ${Buffer.from("alice:secret-password").toString("base64")}`)).toBe(true);
  });
  it("sends the creation or destination revision condition to the provider MOVE", async () => {
    const transport = vi.fn<WebDavTransport>().mockResolvedValue(new Response(null, { status: 204 }));
    const dav = createWebDavClient({ basePath: "/root", webdavConfigEncrypted: encryptWebDavConfig(config) }, { transport });
    await dav.rename("stage", "dst", false);
    expect(new Headers(transport.mock.calls[0]![1].headers).get("Overwrite")).toBe("F");
    await dav.rename("stage", "dst", true, '"expected"');
    const headers = new Headers(transport.mock.calls[1]![1].headers);
    expect(headers.get("If")).toBe('<' + headers.get("Destination") + '> (["expected"])');
    expect(headers.get("Overwrite")).toBe("T");
  });

  it("requires a successful resource type before a destructive operation can infer file or absence", async () => {
    const testTransport = vi.fn<WebDavTransport>().mockImplementation(async () => new Response(
      '<multistatus><response><href>/dav/root/file</href><propstat><status>HTTP/1.1 404 Not Found</status>' +
      '<prop><resourcetype/></prop></propstat></response></multistatus>', { status: 207 },
    ));
    const dav = createWebDavClient({ basePath: "/root", webdavConfigEncrypted: encryptWebDavConfig(config) }, { transport: testTransport });
    await expect(dav.deleteRecycledBatch("file", [{ relativePath: "file", entryType: "FILE" }])).rejects.toMatchObject({ status: 502 });
    expect(testTransport.mock.calls.map(([, init]) => init.method)).toEqual(["PROPFIND"]);
  });

  it("holds a collection lock while removing only verified leaves and empty directories", async () => {
    const paths = new Map([["tree", true], ["tree/batch", false], ["tree/new", false]]);
    const deleted: string[] = [];
    const methods: string[] = [];
    const token = "<urn:uuid:test>";
    const testTransport: WebDavTransport = async (url, request) => {
      const path = url.pathname.slice("/dav/root/".length);
      const headers = new Headers(request.headers);
      methods.push(request.method!);
      if (request.method === "LOCK") {
        expect(headers.get("Depth")).toBe("infinity");
        return new Response(null, { headers: { "Lock-Token": token } });
      }
      if (request.method === "UNLOCK") return new Response(null, { status: 204 });
      if (request.method === "DELETE") {
        expect(headers.get("If")).toBe(`(${token})`);
        paths.delete(path);
        deleted.push(path);
        return new Response(null, { status: 204 });
      }
      expect(request.method).toBe("PROPFIND");
      if (!paths.has(path)) return new Response(null, { status: 404 });
      const entries = [...paths].filter(([key]) => key === path || (headers.get("Depth") === "1" && key.startsWith(path + "/")));
      return new Response(`<multistatus xmlns="DAV:">${entries.map(([key, dir]) =>
        `<response><href>/dav/root/${key}</href><propstat><status>HTTP/1.1 200 OK</status><prop><resourcetype>${dir ? "<collection/>" : ""}</resourcetype></prop></propstat></response>`
      ).join("")}</multistatus>`, { status: 207 });
    };
    const dav = createWebDavClient({ basePath: "/root", webdavConfigEncrypted: encryptWebDavConfig(config) }, { transport: testTransport });
    const batch = [{ relativePath: "tree/batch", entryType: "FILE" }, { relativePath: "tree", entryType: "DIRECTORY" }];
    await expect(dav.deleteRecycledBatch("tree", batch)).rejects.toMatchObject({ status: 409 });
    expect(deleted).toEqual([]);
    expect(methods.at(-1)).toBe("UNLOCK");
    paths.delete("tree/new");
    await dav.deleteRecycledBatch("tree", batch);
    expect(deleted).toEqual(["tree/batch", "tree"]);
  });

  it("maps errors without leaking credentials and refuses redirects", async () => {
    await expect(client().read("denied")).rejects.toThrow("WebDAV HTTP 401");
    await expect(client().read("denied")).rejects.not.toThrow("secret-password");
    await expect(client().read("redirect")).rejects.toThrow("WebDAV HTTP 302");
  });
  it("supports bearer credentials", async () => {
    const dav = createWebDavClient({ basePath: "root", webdavConfigEncrypted: encryptWebDavConfig({ endpoint: config.endpoint, authType: "bearer", token: "opaque-token" }) }, { transport });
    await dav.list();
    expect(requests.at(-1)?.auth).toBe("Bearer opaque-token");
  });
  it.each(["../escape", "a/../../escape", "%2e%2e/escape", "a%2fb", "a\\b", "a\u0000b"])("rejects unsafe path %s before transport", async (path) => {
    const before = requests.length;
    await expect(client().read(path)).rejects.toThrow(/path/i);
    expect(requests).toHaveLength(before);
  });
  it("rejects private DNS with production transport", async () => {
    const dav = createWebDavClient({ basePath: "root", webdavConfigEncrypted: encryptWebDavConfig({ ...config, endpoint: "https://127.0.0.1.nip.io/dav" }) });
    await expect(dav.list()).rejects.toThrow(/WebDAV/);
  });
});
describe("WebDAV encrypted configuration", () => {
  it("encrypts and resolves without accepting plaintext", () => {
    const encrypted = encryptWebDavConfig(config);
    expect(encrypted).not.toContain("secret-password");
    expect(resolveStorageWebDavCredentials({ webdavConfigEncrypted: encrypted })).toMatchObject(config);
    expect(() => resolveStorageWebDavCredentials({ webdavConfigEncrypted: JSON.stringify(config) })).toThrow(/configuration/i);
  });
  it.each(["http://dav.example.com", "https://u:p@dav.example.com", "https://dav.example.com/#x", "https://dav.example.com/#", "https://127.0.0.1", "https://[::1]", "https://dav.example.com/?token=x"])("rejects endpoint %s", (endpoint) => {
    expect(() => validateWebDavConfig({ ...config, endpoint })).toThrow();
  });
});


it("streams an upload with a fixed content length and atomically replaces an object", async () => {
  const dav = client();
  await dav.write("replacement.bin", "old content");
  const content = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(Buffer.from("new ")); controller.enqueue(Buffer.from("content")); controller.close(); } });
  await dav.writeStream("replacement.tmp", content, 11);
  await dav.rename("replacement.tmp", "replacement.bin", true);
  expect((await dav.read("replacement.bin", 11)).toString()).toBe("new content");
  expect(await dav.stat("replacement.tmp")).toBeNull();
});

describe("WebDAV upload deadline", () => {
  const slowNode = () => ({ basePath: "/root", webdavConfigEncrypted: encryptWebDavConfig(config) });

  it("lets an upload run past the 120 s request budget while it keeps moving, and cuts one that stalls", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      // The server takes each chunk 100 s: 300 s in all, but never silent for 120 s.
      const moving: WebDavTransport = async (_url, init) => {
        init.signal?.addEventListener("abort", () => { aborted = true; });
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
          await vi.advanceTimersByTimeAsync(100_000);
        }
        return new Response(null, { status: 201 });
      };
      const body = () => new ReadableStream<Uint8Array>({ start(controller) { for (let i = 0; i < 3; i += 1) controller.enqueue(new Uint8Array(4)); controller.close(); } });
      await createWebDavClient(slowNode(), { transport: moving }).writeStream("big.bin", body(), 12);
      expect(aborted).toBe(false);

      // Silent for 130 s after the first chunk: the signal fires.
      let stalledAborted = false;
      const stalled: WebDavTransport = async (_url, init) => {
        init.signal?.addEventListener("abort", () => { stalledAborted = true; });
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        await reader.read();
        await vi.advanceTimersByTimeAsync(130_000);
        return new Response(null, { status: 201 });
      };
      await createWebDavClient(slowNode(), { transport: stalled }).writeStream("big.bin", body(), 12);
      expect(stalledAborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
