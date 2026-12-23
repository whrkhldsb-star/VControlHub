import os from "node:os";
import { describe, expect, it, vi } from "vitest";

const { lookupMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
}));

import { assertDownloadSourceUrlSafe, linkReachesServerItself, sanitizeMagnetLink, validateDownloadSourceUrl } from "@/lib/downloads/source-url";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";

vi.mock("node:dns/promises", () => ({
  default: { lookup: lookupMock },
  lookup: lookupMock,
}));

describe("validateDownloadSourceUrl", () => {
  it("accepts public http, https and magnet links", () => {
    expect(validateDownloadSourceUrl("https://example.com/file.iso")).toEqual({ ok: true });
    expect(validateDownloadSourceUrl("http://downloads.example.org/a.torrent")).toEqual({ ok: true });
    expect(validateDownloadSourceUrl("magnet:?xt=urn:btih:abcdef")).toEqual({ ok: true });
  });

  it("rejects non-download schemes and malformed URLs", () => {
    expect(validateDownloadSourceUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateDownloadSourceUrl("ftp://example.com/file").ok).toBe(false);
    expect(validateDownloadSourceUrl("not a url").ok).toBe(false);
  });

  it("rejects URLs with userinfo, another protocol's port or excessive length", () => {
    expect(validateDownloadSourceUrl("https://user:pass@example.com/file").ok).toBe(false);
    expect(validateDownloadSourceUrl("https://example.com:22/file").ok).toBe(false);
    expect(validateDownloadSourceUrl(`https://example.com/${"a".repeat(4097)}`).ok).toBe(false);
  });

  it("rejects loopback, private, link-local, multicast and metadata endpoints", () => {
    const blocked = [
      "http://localhost/admin",
      "http://127.0.0.1:8080/",
      "http://10.0.0.5/file",
      "http://172.16.2.3/file",
      "http://192.168.1.8/file",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://224.0.0.1/file",
      // IPv4-mapped and deprecated IPv4-compatible IPv6 forms must resolve to
      // their embedded IPv4 and be blocked (no ::a.b.c.d metadata bypass).
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::127.0.0.1]/",
      "http://[::169.254.169.254]/latest/meta-data/",
      "http://[::a9fe:a9fe]/latest/meta-data/",
    ];

    for (const url of blocked) {
      expect(validateDownloadSourceUrl(url), url).toMatchObject({ ok: false });
    }
  });

  it("rejects hostnames that are explicitly configured as internal suffixes", () => {
    expect(
      validateDownloadSourceUrl("https://files.internal.example/file", {
        blockedHostnameSuffixes: [".internal.example"],
      }),
    ).toMatchObject({ ok: false });
  });
});

describe("why a download link is refused", () => {
  // The page shows this sentence as it is. They were fixed English, whatever
  // language the page was in: a link with a port is a common thing to paste.
  it.each([
    ["", "下载链接不能为空", "The download link is empty"],
    [`https://example.com/${"a".repeat(4097)}`, "下载链接过长", "The download link is too long"],
    ["not a url", "下载链接格式无效", "The download link is not a valid URL"],
    ["ftp://example.com/file", "仅支持 HTTP、HTTPS 或磁力链接", "Only HTTP, HTTPS and magnet links are supported"],
    ["https://user:pass@example.com/file", "下载链接不能包含用户名或密码", "The download link must not contain a username or password"],
    ["https://example.com:25/file", "下载链接的端口 25 属于其他协议（如邮件、SSH、DNS），不能用来下载。请使用网页服务器的端口，例如 80、443、8080 或 8443。",
      "Port 25 in the download link belongs to another protocol (such as mail, SSH or DNS) and cannot be used for downloads. Use a web server's port, such as 80, 443, 8080 or 8443."],
    ["http://localhost/admin", "不允许下载内网或本地域名的资源", "Downloading from an internal or local domain is not allowed"],
    ["http://10.0.0.5/file", "不允许下载内网、本机或链路本地地址的资源", "Downloading from a private, loopback or link-local address is not allowed"],
  ])("%s", (url, chinese, english) => {
    expect(validateDownloadSourceUrl(url)).toEqual({ ok: false, reason: chinese });
    expect(withApiCopyLocale("en", () => validateDownloadSourceUrl(url))).toEqual({ ok: false, reason: english });
  });

  it("names a DNS answer it will not follow, and a host that does not resolve", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    await expect(withApiCopyLocale("en", () => assertDownloadSourceUrlSafe("https://evil.example/file.iso"))).resolves.toEqual({
      ok: false,
      reason: "The download link's host resolves to a private, loopback or link-local address",
    });
    lookupMock.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(assertDownloadSourceUrlSafe("https://missing.example/file.iso")).resolves.toEqual({ ok: false, reason: "下载链接的域名解析失败" });
    lookupMock.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(withApiCopyLocale("en", () => assertDownloadSourceUrlSafe("https://missing.example/file.iso"))).resolves.toEqual({
      ok: false,
      reason: "The download link's host could not be resolved",
    });
  });
});

describe("assertDownloadSourceUrlSafe", () => {
  it("resolves hostnames and rejects DNS answers pointing at private or metadata addresses", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);

    await expect(assertDownloadSourceUrlSafe("https://evil.example/file.iso")).resolves.toMatchObject({
      ok: false,
      reason: "下载链接的域名解析到了内网、本机或链路本地地址",
    });
    expect(lookupMock).toHaveBeenCalledWith("evil.example", { all: true, verbatim: true });
  });

  it("resolves hostnames and rejects DNS answers pointing at unique-local IPv6 addresses", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "fd00::1234", family: 6 }]);

    await expect(assertDownloadSourceUrlSafe("https://ipv6.example/file.iso")).resolves.toMatchObject({
      ok: false,
      reason: "下载链接的域名解析到了内网、本机或链路本地地址",
    });
  });

  it("accepts public DNS answers and skips DNS for magnet links", async () => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);

    await expect(assertDownloadSourceUrlSafe("https://example.com/file.iso")).resolves.toEqual({
      ok: true,
      resolution: {
        hostname: "example.com",
        address: "93.184.216.34",
        port: 443,
      },
    });
    await expect(assertDownloadSourceUrlSafe("magnet:?xt=urn:btih:abcdef")).resolves.toEqual({ ok: true, url: "magnet:?xt=urn:btih:abcdef" });
    expect(lookupMock).toHaveBeenCalledTimes(1);
  });
});

describe("sanitizeMagnetLink", () => {
  it("keeps public trackers over tracker protocols and drops the rest, byte for byte otherwise", () => {
    // aria2 announces to every tracker with a GET or a UDP packet: a tracker on the hub's own network, a local name
    // or a non-tracker scheme is dropped, and the hash and names are not re-encoded on the way.
    const link = "magnet:?xt=urn:btih:ABCDEF0123&dn=Some%20Name%20%5B1080p%5D"
      + "&tr=udp%3A%2F%2Ftracker.example.org%3A6969%2Fannounce"
      + "&tr=http%3A%2F%2F127.0.0.1%3A8080%2Fannounce"
      + "&tr=https%3A%2F%2F10.0.0.5%2Fannounce"
      + "&tr=http%3A%2F%2Ftracker.lan%2Fannounce"
      + "&tr=file%3A%2F%2F%2Fetc%2Fpasswd"
      + "&tr=http%3A%2F%2Fuser%3Apass%40tracker.example.net%2Fannounce"
      + "&tr=wss%3A%2F%2Ftracker.example.com%2F"
      + "&tr=%ZZ";
    expect(sanitizeMagnetLink(link)).toEqual({
      url: "magnet:?xt=urn:btih:ABCDEF0123&dn=Some%20Name%20%5B1080p%5D&tr=udp%3A%2F%2Ftracker.example.org%3A6969%2Fannounce&tr=wss%3A%2F%2Ftracker.example.com%2F",
      droppedTrackers: 6,
    });
  });

  it("leaves a link without trackers alone and reports what the safe form is", async () => {
    expect(sanitizeMagnetLink("magnet:?xt=urn:btih:abcdef&dn=x")).toEqual({ url: "magnet:?xt=urn:btih:abcdef&dn=x", droppedTrackers: 0 });
    await expect(assertDownloadSourceUrlSafe("magnet:?xt=urn:btih:abcdef&tr=http%3A%2F%2Flocalhost%2Fa")).resolves.toEqual({ ok: true, url: "magnet:?xt=urn:btih:abcdef" });
  });
});

describe("a download link may name a port", () => {
  it.each(["http://files.example.com:8080/a.iso", "https://files.example.com:8443/a.iso", "https://files.example.com:9000/a.iso"])(
    "[P3-9] accepts a web server's port and pins it with the address: %s", async (url) => {
      lookupMock.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
      const result = await assertDownloadSourceUrlSafe(url);
      expect(result).toMatchObject({ ok: true, resolution: { hostname: "files.example.com", address: "93.184.216.34", port: Number(new URL(url).port) } });
    });

  it("[P3-9] pins the scheme's port when the link names none", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    await expect(assertDownloadSourceUrlSafe("https://files.example.com/a.iso")).resolves.toMatchObject({ resolution: { port: 443 } });
  });

  it.each(["http://files.example.com:22/", "https://files.example.com:25/", "http://files.example.com:6667/", "http://files.example.com:0/"])(
    "[P3-9] refuses another protocol's port: %s", async (url) => {
      await expect(assertDownloadSourceUrlSafe(url)).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("属于其他协议") });
      expect(lookupMock).not.toHaveBeenCalledWith("files.example.com", expect.anything());
    });

  it("refuses a port on the platform's own address, where no firewall stands between it and its services", async () => {
    vi.spyOn(os, "networkInterfaces").mockReturnValue({ eth0: [{ address: "93.184.216.34" } as os.NetworkInterfaceInfo] });
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    await expect(assertDownloadSourceUrlSafe("http://hub.example.com:9200/")).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("平台自己") });
    // Its web server is as public as any other.
    await expect(assertDownloadSourceUrlSafe("https://hub.example.com/file")).resolves.toMatchObject({ ok: true });
    vi.restoreAllMocks();
  });

  it("[P3-9] still refuses a private address whatever its port", () => {
    expect(validateDownloadSourceUrl("http://127.0.0.1:3202/file")).toMatchObject({ ok: false, reason: "不允许下载内网、本机或链路本地地址的资源" });
  });
});

describe("linkReachesServerItself", () => {
  const resolution = { hostname: "files.example.com", address: "203.0.113.20", port: 8080 };

  it("[R4-5] finds a link with a port that leads to the server fetching it, by its address or its host name", async () => {
    expect(await linkReachesServerItself("http://files.example.com:8080/x", resolution, "203.0.113.20")).toBe(true);
    expect(await linkReachesServerItself("http://files.example.com:8080/x", resolution, "FILES.example.com")).toBe(true);
    lookupMock.mockResolvedValueOnce([{ address: "::ffff:203.0.113.20", family: 6 }]);
    expect(await linkReachesServerItself("http://files.example.com:8080/x", resolution, "vps.example.net")).toBe(true);
  });

  it("[R4-5] leaves alone a link without a port, and one leading to another server", async () => {
    expect(await linkReachesServerItself("http://files.example.com/x", { ...resolution, port: 80 }, "203.0.113.20")).toBe(false);
    expect(await linkReachesServerItself("http://files.example.com:8080/x", resolution, "198.51.100.7")).toBe(false);
    lookupMock.mockRejectedValueOnce(new Error("ENOTFOUND"));
    expect(await linkReachesServerItself("http://files.example.com:8080/x", resolution, "gone.example.net")).toBe(false);
  });
});
