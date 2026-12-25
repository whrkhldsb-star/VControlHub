import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns.lookup, default: { lookup: dns.lookup } }));

import { pinHttpSourceForAria2, resolveDownloadRedirects } from "../redirect-chain";
import type { DownloadSourceResolution } from "../source-url";

const PUBLIC: Record<string, string> = {
  "downloads.example.com": "203.0.113.10",
  "cdn.example.net": "203.0.113.20",
  "evil.example.org": "203.0.113.30",
  "metadata.example.org": "169.254.169.254",
};

beforeEach(() => {
  dns.lookup.mockReset().mockImplementation(async (host: string) => {
    const address = PUBLIC[host];
    if (!address) throw new Error("ENOTFOUND");
    return [{ address, family: 4 }];
  });
});

describe("resolveDownloadRedirects", () => {
  it("follows a public redirect chain hop by hop, pinning each validated address", async () => {
    const probe = vi.fn(async (url: string, _resolution: DownloadSourceResolution) => (url.includes("downloads.example.com") ? "https://cdn.example.net/file.iso" : null));
    await expect(resolveDownloadRedirects("https://downloads.example.com/latest", { probe })).resolves.toEqual({
      ok: true,
      url: "https://cdn.example.net/file.iso",
      resolution: { hostname: "cdn.example.net", address: "203.0.113.20", port: 443 },
    });
    expect(probe.mock.calls.map(([, resolution]) => resolution.address)).toEqual(["203.0.113.10", "203.0.113.20"]);
  });

  it("refuses a redirect to a link-local, loopback or private address", async () => {
    const toMetadata = vi.fn(async () => "http://169.254.169.254/latest/meta-data/");
    const result = await resolveDownloadRedirects("https://evil.example.org/x", { probe: toMetadata });
    expect(result.ok).toBe(false);
    const viaDns = vi.fn(async () => "http://metadata.example.org/");
    expect((await resolveDownloadRedirects("https://evil.example.org/x", { probe: viaDns })).ok).toBe(false);
    const toLoopback = vi.fn(async () => "http://127.0.0.1:3000/api/admin");
    expect((await resolveDownloadRedirects("https://evil.example.org/x", { probe: toLoopback })).ok).toBe(false);
  });

  it("caps the number of redirects", async () => {
    const loop = vi.fn(async () => "https://downloads.example.com/again");
    const result = await resolveDownloadRedirects("https://downloads.example.com/start", { probe: loop, maxRedirects: 3 });
    if (result.ok) throw new Error("Expected the redirect limit");
    expect(localizeStoredSentence(result.reason, "zh")).toBe("下载链接重定向次数过多");
    expect(localizeStoredSentence(result.reason, "en")).toBe("The download link redirects too many times");
  });

  it("keeps the refused hop and its reason readable in either language", async () => {
    const probe = vi.fn(async () => "http://127.0.0.1/api/admin");
    const result = await resolveDownloadRedirects("https://evil.example.org/x", { probe });
    if (result.ok) throw new Error("Expected a refused redirect");
    expect(localizeStoredSentence(result.reason, "zh")).toBe("重定向目标被拒绝：不允许下载内网、本机或链路本地地址的资源");
    expect(localizeStoredSentence(result.reason, "en")).toBe("Redirect target refused: Downloading from a private, loopback or link-local address is not allowed");
    const invalid = await resolveDownloadRedirects("https://evil.example.org/x", { probe: async () => "http://[bad" });
    if (invalid.ok) throw new Error("Expected an invalid address");
    expect(localizeStoredSentence(invalid.reason, "zh")).toBe("下载链接重定向到了无效的地址");
  });

  it("hands the URL over unchanged when the probe cannot reach it (aria2 then refuses redirects)", async () => {
    const failing = vi.fn(async () => { throw new Error("ECONNRESET"); });
    await expect(resolveDownloadRedirects("https://downloads.example.com/file", { probe: failing })).resolves.toMatchObject({ ok: true, url: "https://downloads.example.com/file" });
  });
});

describe("pinHttpSourceForAria2", () => {
  it("hands aria2 the validated address for plain http and keeps the name in a Host header", () => {
    expect(pinHttpSourceForAria2("http://downloads.example.com/a/b.iso?x=1", { hostname: "downloads.example.com", address: "203.0.113.10", port: 80 })).toEqual({
      uri: "http://203.0.113.10/a/b.iso?x=1",
      options: { header: "Host: downloads.example.com" },
    });
    expect(pinHttpSourceForAria2("http://v6.example.com/f", { hostname: "v6.example.com", address: "2001:db8::10", port: 80 }).uri).toBe("http://[2001:db8::10]/f");
  });

  it("leaves https, IP-literal and unresolved sources untouched", () => {
    expect(pinHttpSourceForAria2("https://cdn.example.net/file.iso", { hostname: "cdn.example.net", address: "203.0.113.20", port: 443 })).toEqual({ uri: "https://cdn.example.net/file.iso", options: {} });
    expect(pinHttpSourceForAria2("http://203.0.113.10/file", { hostname: "203.0.113.10", address: "203.0.113.10", port: 80 })).toEqual({ uri: "http://203.0.113.10/file", options: {} });
    expect(pinHttpSourceForAria2("magnet:?xt=urn:btih:abc", undefined)).toEqual({ uri: "magnet:?xt=urn:btih:abc", options: {} });
  });
});

describe("a port in a download link", () => {
  it("[P3-9] keeps the port on aria2's pinned address and in the Host header", () => {
    expect(pinHttpSourceForAria2("http://downloads.example.com:8080/a.iso", { hostname: "downloads.example.com", address: "203.0.113.10", port: 8080 })).toEqual({
      uri: "http://203.0.113.10:8080/a.iso",
      options: { header: "Host: downloads.example.com:8080" },
    });
  });

  it("[P3-9] refuses a redirect to another protocol's port, and pins a web port the redirect names", async () => {
    const toSmtp = vi.fn(async () => "http://cdn.example.net:25/");
    await expect(resolveDownloadRedirects("https://downloads.example.com/x", { probe: toSmtp })).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("25") });
    const toAltPort = vi.fn(async (url: string) => (url.includes("downloads.example.com") ? "https://cdn.example.net:8443/file.iso" : null));
    await expect(resolveDownloadRedirects("https://downloads.example.com/x", { probe: toAltPort })).resolves.toMatchObject({
      ok: true, resolution: { hostname: "cdn.example.net", port: 8443 },
    });
  });
});
