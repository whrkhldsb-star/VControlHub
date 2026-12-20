import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

const swSource = fs.readFileSync(path.join(process.cwd(), "public/sw.js"), "utf8");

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
	it("does not pre-cache authenticated app pages during install", () => {
		const precacheBlock = swSource.slice(
			swSource.indexOf("const PRECACHE_URLS"),
			swSource.indexOf('self.addEventListener("install"'),
		);
		expect(precacheBlock).toContain('"/offline"');
		expect(precacheBlock).not.toContain('"/dashboard"');
		expect(precacheBlock).not.toContain('"/servers"');
		expect(precacheBlock).not.toContain('"/files"');
		expect(precacheBlock).not.toContain('"/settings"');
	});

	it("pre-caches without the visitor's cookies, so the offline page never holds someone's signed-in shell", () => {
		const installBlock = swSource.slice(swSource.indexOf("async function precachePublicShell"), swSource.indexOf("const MAX_RUNTIME_ENTRIES"));
		expect(installBlock).toContain('credentials: "omit"');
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

	it("never stores authenticated navigation responses", () => {
		const navigationBlock = swSource.slice(
			swSource.indexOf('if (request.mode === "navigate")'),
			swSource.indexOf("// Same-origin static assets"),
		);
		expect(swSource).not.toContain("VCH_PWA_WARM_ROUTE");
		expect(navigationBlock).not.toContain("cache.put");
		expect(navigationBlock).not.toContain("caches.match(request)");
		expect(navigationBlock).toContain('caches.match("/offline", { cacheName: SHELL_CACHE })');
	});

	it("keeps API requests out of the cache", () => {
		expect(swSource).toContain("function isApiRequest");
		expect(swSource).toContain('url.pathname.startsWith("/api/")');
		expect(swSource).toContain("if (isApiRequest(url)) return;");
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

	it("supports skip-waiting so the update prompt can activate a new worker", () => {
		expect(swSource).toContain("VCH_PWA_SKIP_WAITING");
		expect(swSource).toContain("self.skipWaiting()");
	});

	it("matches only the exact public icon assets, not an /icon prefix", () => {
		expect(swSource).toContain('const ICON_ASSETS = new Set(["/icon.png", "/icon-192x192.png", "/apple-icon.png", "/favicon.ico"])');
		expect(swSource).not.toContain('url.pathname.startsWith("/icon")');
	});

	it("serves the manifest stale-while-revalidate and refreshes the cache in the background", () => {
		const manifestBlock = swSource.slice(swSource.indexOf("if (isManifest(url))"));
		expect(manifestBlock).toContain("caches.match(request, { cacheName: SHELL_CACHE })");
		expect(manifestBlock).toContain("cache.put(request, copy)");
		expect(manifestBlock).toContain("event.waitUntil(refresh)");
		expect(manifestBlock).toContain('credentials: "omit"');
		// Stale copy wins: the cached response is returned without awaiting the network.
		expect(manifestBlock).toContain("cached || (await refresh)");
		// The static-asset matcher no longer includes the manifest.
		const staticMatcher = swSource.slice(swSource.indexOf("function isStaticAsset"), swSource.indexOf("function isManifest"));
		expect(staticMatcher).not.toContain("manifest");
	});

});
