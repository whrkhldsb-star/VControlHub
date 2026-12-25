import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

const swSource = fs.readFileSync(path.join(process.cwd(), "public/sw.js"), "utf8");

/** Runs public/sw.js against doubles; `cached` seeds the shell cache by path. */
function sandbox(options: { fetch?: (request: Request) => Promise<Response>; cached?: Record<string, string> } = {}) {
  const origin = "https://fixture.test";
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const store = new Map(Object.entries(options.cached ?? {}).map(([path, body]) => [`vch-shell-v8-shell|${origin}${path}`, body]));
  const puts: Array<{ cache: string; url: string }> = [];
  const fetch = vi.fn(options.fetch ?? (async () => new Response("network", { headers: { "Cache-Control": "public, max-age=60" } })));
  const skipWaiting = vi.fn(async () => undefined);
  const urlOf = (request: Request | string) => typeof request === "string" ? new URL(request, origin).href : request.url;
  runInNewContext(swSource, { URL, Request, Response, fetch,
    self: { location: { origin }, addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => listeners.set(type, listener), skipWaiting, clients: { claim() {} } },
    caches: {
      match: async (request: Request | string, { cacheName }: { cacheName: string }) => {
        const body = store.get(`${cacheName}|${urlOf(request)}`);
        return body === undefined ? undefined : new Response(body);
      },
      open: async (cacheName: string) => ({
        put: async (request: Request, response: Response) => { puts.push({ cache: cacheName, url: request.url }); store.set(`${cacheName}|${request.url}`, await response.text()); },
        keys: async () => [],
      }),
    },
  });
  const run = (type: string, event: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = [];
    let answer: Promise<Response> | undefined;
    listeners.get(type)!({ ...event, respondWith: (work: Promise<Response>) => { answer = work; pending.push(work); }, waitUntil: (work: Promise<unknown>) => { pending.push(work); } });
    // Work a handler registers while earlier work runs is waited for too.
    const settled = (async () => { for (let index = 0; index < pending.length; index++) await pending[index]; })();
    return { answer, settled };
  };
  return {
    origin, fetch, puts, skipWaiting,
    dispatch: async (request: string | { url: string; method: string; mode: string; headers: Headers }) =>
      run("fetch", { request: typeof request === "string" ? new Request(origin + request) : request }),
    message: async (data: Record<string, unknown>) => { await run("message", { data }).settled; },
  };
}

describe("public/sw.js PWA cache policy", () => {
  it("only stores anonymous public static responses, and leaves manifest query variants to the network", async () => {
    const origin = "https://fixture.test";
    const put = vi.fn();
    let policy = "private, no-store";
    const fetch = vi.fn(async (_request: Request) => new Response("fixture", { headers: { "Cache-Control": policy } }));
    type FetchEvent = { request: Request; respondWith: (r: Promise<Response>) => void; waitUntil: (work: Promise<unknown>) => void };
    const listeners = new Map<string, (event: FetchEvent) => void>();
    runInNewContext(swSource, { URL, Request, Response, fetch, self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
      caches: { match: async () => undefined, open: async () => ({ put, keys: async () => [] }) } });
    const dispatch = async (path: string) => {
      const pending: Promise<unknown>[] = [];
      const respondWith = vi.fn((work: Promise<Response>) => { pending.push(work); });
      listeners.get("fetch")!({ request: new Request(origin + path), respondWith, waitUntil: work => { pending.push(work); } });
      for (const work of pending) await work;
      return respondWith;
    };
    expect(await dispatch("/manifest.webmanifest?variant=fixture")).not.toHaveBeenCalled();
    await dispatch("/_next/static/chunks/app.js");
    expect(fetch.mock.calls[0]?.[0]).toMatchObject({ credentials: "omit", redirect: "error" });
    expect(put).not.toHaveBeenCalled();
    policy = "public, max-age=3600";
    await dispatch("/_next/static/chunks/app.js");
    expect(put).toHaveBeenCalledTimes(1);
  });
  it("installs just the localized offline article and native retry even if an icon fails", async () => {
    const origin = "https://fixture.test";
    class WorkerRequest extends Request { constructor(url: string, init: RequestInit) { super(new URL(url, origin), init); } }
    const writes = new Map<string, Response>();
    let install!: (event: { waitUntil: (task: Promise<void>) => void }) => void;
    runInNewContext(swSource, { Request: WorkerRequest, Response,
      self: { addEventListener(type: string, fn: typeof install) { if (type === "install") install = fn; }, skipWaiting() {} },
      caches: { open: async () => ({ put: async (r: Request, response: Response) => { writes.set(new URL(r.url).pathname, response); } }) },
      fetch: async (r: Request) => {
        expect(r.credentials).toBe("omit");
        if (r.url.endsWith("/icon.png")) throw Error("missing fixture icon");
        return new Response('<script src="/_next/static/chunk.js"></script><article data-offline-document="zh-CN"><h1>当前离线</h1><a href="">重试连接</a></article>', { headers: { "Cache-Control": "private" } });
      },
    });
    let work!: Promise<void>;
    install({ waitUntil: task => { work = task; } });
    await work;
    expect([...writes.keys()]).toEqual(["/offline"]);
    const document = await writes.get("/offline")!.text();
    expect(document).toContain('<html lang="zh-CN">');
    expect(document).toContain('<a href="">重试连接</a>');
    expect(document).not.toMatch(/<script|_next|<link/);
  });

  it("limits cache cleanup on activation and sign-out to VControlHub caches", async () => {
    const names = new Set(["vch-shell-v7-shell", "vch-shell-v7-runtime", "vch-shell-v8-shell", "vch-shell-v8-runtime", "other-app-offline"]);
    type WorkerEvent = { data?: { type: string }; waitUntil: (work: Promise<unknown>) => void };
    const listeners = new Map<string, (event: WorkerEvent) => void>();
    runInNewContext(swSource, {
      self: { addEventListener: listeners.set.bind(listeners), clients: { claim() {} } },
      caches: { keys: async () => [...names], delete: async (key: string) => names.delete(key) },
    });
    for (const event of ["activate", "message"]) {
      let work: Promise<unknown> | undefined;
      listeners.get(event)!({ data: { type: "VCH_PWA_CLEAR_CACHES" }, waitUntil: (task) => { work = task; } });
      await work;
      expect([...names]).toEqual(event === "activate" ? ["vch-shell-v8-shell", "vch-shell-v8-runtime", "other-app-offline"] : ["vch-shell-v8-shell", "other-app-offline"]);
    }
  });


  it("answers a page load from the network and keeps nothing of it, falling back to the shell's offline page", async () => {
    const page = new Response("<html>dashboard</html>", { headers: { "Cache-Control": "public, max-age=600" } });
    const online = sandbox({ fetch: async () => page });
    const navigate = { url: online.origin + "/dashboard", method: "GET", mode: "navigate", headers: new Headers() };
    expect(await (await online.dispatch(navigate)).answer).toBe(page);
    expect(online.puts).toEqual([]);
    const offline = sandbox({ fetch: async () => { throw new TypeError("network down"); }, cached: { "/offline": "offline page" } });
    expect(await (await (await offline.dispatch({ ...navigate, url: offline.origin + "/dashboard" })).answer)!.text()).toBe("offline page");
    expect((await (await sandbox({ fetch: async () => { throw new TypeError("network down"); } }).dispatch(navigate)).answer)!.status).toBe(503);
  });

  it("leaves API requests and unknown paths that merely start like an icon to the network", async () => {
    const worker = sandbox();
    for (const path of ["/api/servers", "/icon-evil.png", "/icons/app.js"]) {
      expect((await worker.dispatch(path)).answer, path).toBeUndefined();
    }
    expect(worker.fetch).not.toHaveBeenCalled();
    await (await worker.dispatch("/icon.png")).settled;
    expect(worker.puts).toEqual([{ cache: "vch-shell-v8-runtime", url: worker.origin + "/icon.png" }]);
  });

  it("serves a cached manifest at once and refreshes it in the background, without cookies", async () => {
    const fresh = Promise.withResolvers<Response>();
    const worker = sandbox({ fetch: () => fresh.promise, cached: { "/manifest.webmanifest": "old manifest" } });
    const { answer, settled } = await worker.dispatch("/manifest.webmanifest");
    expect(await (await answer!).text()).toBe("old manifest");
    expect(worker.fetch.mock.calls[0]![0]).toMatchObject({ credentials: "omit" });
    fresh.resolve(new Response("new manifest", { headers: { "Cache-Control": "public, max-age=60" } }));
    await settled;
    expect(worker.puts).toEqual([{ cache: "vch-shell-v8-shell", url: worker.origin + "/manifest.webmanifest" }]);
  });

  it("activates a waiting worker when the update prompt asks", async () => {
    const worker = sandbox();
    await worker.message({ type: "VCH_PWA_SKIP_WAITING" });
    expect(worker.skipWaiting).toHaveBeenCalledOnce();
  });

});
