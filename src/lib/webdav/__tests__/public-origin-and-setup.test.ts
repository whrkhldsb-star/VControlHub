/**
 * Fable UX audit, Wave 3B: storage, files, downloads, shares, sync, WebDAV and the file Agent.
 *
 * Each block names the finding it pins. The code under test runs for real; only what it reaches outside the
 * process (the database, the lock connection, the network) is stood in for. The same findings are also pinned
 * where their code lives: recycle-bin.test.ts, operation-job.test.ts, move-file-action.test.ts,
 * files-browser-spa.test.tsx, the share route tests and storage/actions.test.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { testWebDavEndpoint } from "@/components/storage/webdav-setup-panel";
import * as filesPageCopy from "@/lib/i18n/dictionaries/files-page";
import { forwardedScheme, isLocalNetworkHost, resolveWebDavPublicOrigin } from "@/lib/webdav/public-origin";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S3-P2-10: the WebDAV address and its setup", () => {
  const headers = (init: Record<string, string>) => new Headers(init);

  it("shows the configured public address when there is one", () => {
    expect(resolveWebDavPublicOrigin({ baseUrl: "https://hub.example.com/", headers: headers({ host: "10.0.0.5:3000" }) }))
      .toEqual({ origin: "https://hub.example.com", source: "configured" });
    // A setting that is no address does not become one.
    expect(resolveWebDavPublicOrigin({ baseUrl: "hub.example.com", headers: headers({ host: "files.example.com" }) }))
      .toEqual({ origin: "https://files.example.com", source: "request" });
    expect(resolveWebDavPublicOrigin({ baseUrl: "ftp://hub.example.com", headers: headers({ host: "files.example.com" }) }).source).toBe("request");
  });

  it("does not turn a missing x-forwarded-proto into http", () => {
    // The bug: an HTTPS site behind a proxy that does not send the header showed http://.
    expect(resolveWebDavPublicOrigin({ headers: headers({ host: "files.example.com" }) }).origin).toBe("https://files.example.com");
    expect(resolveWebDavPublicOrigin({ headers: headers({ "x-forwarded-host": "files.example.com, internal", host: "127.0.0.1:3000" }) }).origin).toBe("https://files.example.com");
    // What a proxy does say is believed, in every header it may use.
    expect(forwardedScheme(headers({ "x-forwarded-proto": "https, http" }))).toBe("https");
    expect(forwardedScheme(headers({ "x-forwarded-proto": "http" }))).toBe("http");
    expect(forwardedScheme(headers({ forwarded: 'for=203.0.113.5;proto=https;host="files.example.com"' }))).toBe("https");
    expect(forwardedScheme(headers({ "x-forwarded-ssl": "on" }))).toBe("https");
    expect(forwardedScheme(headers({ "x-forwarded-port": "443" }))).toBe("https");
    expect(forwardedScheme(headers({ "cf-visitor": '{"scheme":"https"}' }))).toBe("https");
    expect(forwardedScheme(headers({ host: "files.example.com" }))).toBeNull();
    expect(resolveWebDavPublicOrigin({ headers: headers({ host: "files.example.com", "x-forwarded-proto": "http" }) }).origin).toBe("http://files.example.com");
  });

  it("keeps http for a development or LAN address that says nothing", () => {
    for (const host of ["localhost:3000", "127.0.0.1:3000", "192.168.1.20", "10.0.0.5:8080", "172.20.0.2", "nas", "hub.local", "[::1]:3000", "[fd00::1]"]) {
      expect(isLocalNetworkHost(host), host).toBe(true);
      expect(resolveWebDavPublicOrigin({ headers: headers({ host }) }).origin).toBe(`http://${host}`);
    }
    for (const host of ["files.example.com", "8.8.8.8", "172.32.0.1", "fdroid.example.org", "[2001:db8::1]"]) expect(isLocalNetworkHost(host), host).toBe(false);
    expect(resolveWebDavPublicOrigin({ headers: headers({}) })).toEqual({ origin: "", source: "request" });
  });

  it("prefers the address the browser is on over the server's reading of the request", () => {
    const panel = source("src/components/storage/webdav-setup-panel.tsx");
    expect(panel).toContain('const shownOrigin = originSource === "configured" ? origin : browserOrigin || origin;');
    expect(source("src/app/files/webdav/page.tsx")).toContain("resolveWebDavPublicOrigin({ baseUrl: config.app.baseUrl, headers: await headers() })");
    expect(source("src/app/files/webdav/page.tsx")).not.toContain('?? "http"');
  });

  const reply = (status: number, dav = true) => new Response(null, { status, headers: dav ? { DAV: "1" } : {} });

  it("tests the connection the way a client starts: OPTIONS, then a listing with the token", async () => {
    const url = "https://hub.example.com/api/webdav/node-1/";
    const request = vi.fn(async () => reply(204)) as unknown as typeof fetch;
    expect(await testWebDavEndpoint(url, "", request)).toEqual({ state: "reachable" });
    expect(vi.mocked(request)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(request).mock.calls[0]).toEqual([url, { method: "OPTIONS", credentials: "omit", cache: "no-store" }]);

    const authorized = vi.fn().mockResolvedValueOnce(reply(204)).mockResolvedValueOnce(reply(207)) as unknown as typeof fetch;
    expect(await testWebDavEndpoint(url, "vch_token", authorized)).toEqual({ state: "authorized" });
    // The token travels as a header to this installation, never in the address, and no cookie goes along.
    expect(vi.mocked(authorized).mock.calls[1]).toEqual([url, {
      method: "PROPFIND", credentials: "omit", cache: "no-store", headers: { Authorization: "Bearer vch_token", Depth: "0" },
    }]);
  });

  it("says what is wrong in the terms of the answer", async () => {
    const url = "https://hub.example.com/api/webdav/node-1/";
    const after = (status: number) => vi.fn().mockResolvedValueOnce(reply(204)).mockResolvedValueOnce(reply(status)) as unknown as typeof fetch;
    expect(await testWebDavEndpoint(url, "t", after(401))).toEqual({ state: "unauthorized", status: 401 });
    expect(await testWebDavEndpoint(url, "t", after(403))).toEqual({ state: "forbidden", status: 403 });
    expect(await testWebDavEndpoint(url, "t", after(404))).toEqual({ state: "notFound", status: 404 });
    expect(await testWebDavEndpoint(url, "t", after(429))).toEqual({ state: "rateLimited", status: 429 });
    // A proxy that does not pass PROPFIND on.
    expect(await testWebDavEndpoint(url, "t", after(405))).toEqual({ state: "unexpected", status: 405 });
    // Something answers, but it is not the WebDAV endpoint.
    expect(await testWebDavEndpoint(url, "", (async () => reply(200, false)) as unknown as typeof fetch)).toEqual({ state: "notDav", status: 200 });
    expect(await testWebDavEndpoint(url, "", (async () => reply(502)) as unknown as typeof fetch)).toEqual({ state: "unexpected", status: 502 });
    expect(await testWebDavEndpoint(url, "", (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch)).toEqual({ state: "network" });
    // Every outcome has its sentence, in both languages.
    for (const state of ["reachable", "authorized", "unauthorized", "forbidden", "notFound", "rateLimited", "notDav", "unexpected", "network"]) {
      expect(filesPageCopy.zh[`filesPage.webdav.test.result.${state}`], state).toBeTruthy();
      expect(filesPageCopy.en[`filesPage.webdav.test.result.${state}`], state).toBeTruthy();
    }
  });

  it("says which clients work instead of claiming locks it does not have", () => {
    // LOCK and UNLOCK are not implemented: the endpoint keeps advertising class 1 and the page says what follows.
    const handler = source("src/lib/webdav/handler.ts");
    expect(handler).toContain('DAV: "1"');
    expect(handler).not.toMatch(/WEBDAV_ALLOW_HEADER = "[^"]*LOCK/);
    expect(filesPageCopy.en["filesPage.webdav.clients.noLocks"]).toContain("405");
    expect(filesPageCopy.en["filesPage.webdav.clients.verified"]).toMatch(/rclone.*cadaver/);
    expect(filesPageCopy.zh["filesPage.webdav.clients.davfs"]).toContain("use_locks 0");
  });
});
