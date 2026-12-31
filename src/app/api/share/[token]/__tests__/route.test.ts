vi.mock("@/lib/storage/archive-access", () => ({
  openManagedArchive: async ({open}: {open: (excluded: string[]) => unknown}) => open([]),
}));
vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => async () => {} }));
import { Readable } from "node:stream";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";

vi.mock("@/lib/storage/file-content", () => ({ streamStorageFile: vi.fn() }));
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRateLimitStore } from "@/lib/rate-limit/store";

const traffic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/share-link/access-logs", () => ({ recordShareTraffic: traffic }));

vi.mock("@/lib/share-link/service", async (importOriginal) => ({
  hashShareToken: (await importOriginal<typeof import("@/lib/share-link/service")>()).hashShareToken,
  authorizeShareDownload: vi.fn(),
  assertShareStillAt: vi.fn(async () => {}),
  recordShareDownload: vi.fn(async () => {}),
  shareIgnoresCase: (await importOriginal<typeof import("@/lib/share-link/service")>()).shareIgnoresCase,
  assertShareTargetNotDeleted: vi.fn(async () => undefined),
  normalizeSharePath: vi.fn((value: string) => value.replace(/^\/+/, "")),
  releaseShareQuotaClaim: vi.fn(async () => undefined),
  resolveShareToken: vi.fn(),
}));

const { authorizeShareDownload, hashShareToken, recordShareDownload, resolveShareToken } = await import("@/lib/share-link/service");
const { SharePasswordIncorrectError, SharePasswordRequiredError } = await import("@/lib/share-link/download-accounting");
const { createShareDownloadTicket } = await import("@/lib/share-link/download-ticket");
const route = await import("../route");

describe("share token file route", () => {
  let tempRoot: string;
  let previousSlug: string | undefined;

  beforeEach(async () => {
    previousSlug = process.env.APP_SLUG;
    process.env.APP_SLUG = "vcontrolhub";
    tempRoot = await mkdtemp(path.join(tmpdir(), "share-route-expanded-"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (previousSlug === undefined) {
      delete process.env.APP_SLUG;
    } else {
      process.env.APP_SLUG = previousSlug;
    }
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it.each(["HEAD", "GET"] as const)("refuses a file archive via %s before opening the SFTP connection", async method => {
    const { releaseShareQuotaClaim } = await import("@/lib/share-link/service");
    const ssh = await import("@/lib/ssh/client");
    const connect = vi.spyOn(ssh, "connectSsh").mockRejectedValue(new Error("unexpected SSH"));
    vi.mocked(releaseShareQuotaClaim).mockClear();
    try {
      vi.mocked(resolveShareToken).mockResolvedValueOnce({ id: "file-archive", entryType: "FILE", path: "f", storageNode: { driver: "SFTP" } } as never);
      const response = await route[method](new Request("http://local/api/share/token?archive=1", { method }), { params: Promise.resolve({ token: "share-file-archive-test" }) });
      expect(response.status).toBe(400);
      expect(connect).not.toHaveBeenCalled();
      expect(releaseShareQuotaClaim).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
      vi.mocked(releaseShareQuotaClaim).mockClear();
    }
  });

  it("delivers an anonymous WebDAV share inline without exposing credentials", async () => {
    const { streamStorageFile } = await import("@/lib/storage/file-content");
    vi.mocked(streamStorageFile).mockResolvedValueOnce({ stream: Readable.from("dav text"), size: 8, close: vi.fn() } as never);
    vi.mocked(resolveShareToken).mockResolvedValueOnce({
      id: "dav_share", storageNodeId: "dav_node",
      storageNode: { id: "dav_node", driver: "WEBDAV", basePath: "/", webdavConfigEncrypted: "secret-cipher" },
      entryType: "FILE", path: "hello.txt", name: "hello.txt",
    } as never);
    const response = await route.GET(new Request("http://local/api/share/dav?inline=1"), { params: Promise.resolve({ token: "dav-public-token-12345" }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/^inline/);
    expect(await response.text()).toBe("dav text");
    expect([...response.headers.values()].join(" ")).not.toContain("secret-cipher");
  });

  it("resolves LOCAL share links against expanded app slug storage roots", async () => {
    const expandedRoot = path.join(tempRoot, "vcontrolhub", "storage");
    await mkdir(path.join(expandedRoot, "docs"), { recursive: true });
    const absolutePath = path.join(expandedRoot, "docs", "hello.txt");
    await writeFile(absolutePath, "hello share");

    vi.mocked(resolveShareToken).mockResolvedValueOnce({
      storageNode: {
        id: "node_1",
        name: "本机存储",
        driver: "LOCAL",
        basePath: path.join(tempRoot, "${APP_SLUG:-vcontrolhub}", "storage"),
      },
      entryType: "FILE",
      path: "docs/hello.txt",
      name: "hello.txt",
    } as never);

    const response = await route.GET(new Request("http://local/api/share/token"), {
      params: Promise.resolve({ token: "share-token-12345" }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("hello.txt");
    await expect(response.text()).resolves.toBe("hello share");
  });

  it("answers HEAD with headers only, without claiming a download", async () => {
    // Next answers HEAD with GET when a route has no HEAD: a download
    // manager's HEAD used up a one-download link before the download.
    const { releaseShareQuotaClaim } = await import("@/lib/share-link/service");
    await writeFile(path.join(tempRoot, "report.pdf"), "%PDF-1.7");
    vi.mocked(resolveShareToken).mockClear();
    vi.mocked(resolveShareToken).mockResolvedValueOnce({
      id: "share_head", storageNodeId: "node_1",
      storageNode: { id: "node_1", driver: "LOCAL", basePath: tempRoot },
      entryType: "FILE", path: "report.pdf", name: "report.pdf",
    } as never);
    const response = await route.HEAD(new Request("http://local/api/share/token", { method: "HEAD" }), {
      params: Promise.resolve({ token: "share-token-12345" }),
    });
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("content-disposition")).toContain("report.pdf");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(vi.mocked(resolveShareToken).mock.calls[0]?.[3]).toMatchObject({ allowPreview: false });
    expect(releaseShareQuotaClaim).not.toHaveBeenCalled();
  });

  it("answers HEAD for a missing local object without a download claim", async () => {
    vi.mocked(resolveShareToken).mockResolvedValueOnce({
      id: "gone", storageNodeId: "local", storageNode: { id: "local", driver: "LOCAL", basePath: tempRoot },
      path: "missing", name: "missing", entryType: "FILE",
    } as never);
    const response = await route.HEAD(new Request("http://local/api/share/token", { method: "HEAD" }), {
      params: Promise.resolve({ token: "share-token-12345" }),
    });
    expect(response.status).toBe(404);
    expect(vi.mocked(resolveShareToken).mock.lastCall?.[3]).toMatchObject({ allowPreview: false });
  });

  it.each<[string, string]>([['hello.txt', 'inline'], ['attack.html', 'attachment'], ['attack.svg', 'attachment']])("restricts inline content for %s", async (name: string, disposition: string) => {
    await writeFile(path.join(tempRoot, name), '<script>alert(1)</script>');
    vi.mocked(resolveShareToken).mockResolvedValueOnce({
      storageNode: { id: 'node_1', driver: 'LOCAL', basePath: tempRoot },
      entryType: 'FILE', path: name, name,
    } as never);
    const response = await route.GET(new Request('http://local/api/share/token?inline=1'), {
      params: Promise.resolve({ token: 'share-token-12345' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toMatch(new RegExp(`^${disposition}`));
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    await response.text();
  });

  it("streams LOCAL directory shares as tar.gz archives", async () => {
    const expandedRoot = path.join(tempRoot, "vcontrolhub", "storage");
    await mkdir(path.join(expandedRoot, "docs"), { recursive: true });
    await writeFile(path.join(expandedRoot, "docs", "hello.txt"), "hello archive");

    vi.mocked(resolveShareToken).mockResolvedValueOnce({
      storageNode: {
        id: "node_1",
        name: "本机存储",
        driver: "LOCAL",
        basePath: path.join(tempRoot, "${APP_SLUG:-vcontrolhub}", "storage"),
      },
      entryType: "DIRECTORY",
      path: "docs",
      name: "资料 目录",
    } as never);

    const response = await route.GET(new Request("http://local/api/share/token?archive=1"), {
      params: Promise.resolve({ token: "share-token-12345" }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/gzip");
    expect(response.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect(response.headers.get("content-disposition")).toContain("%E8%B5%84%E6%96%99-%E7%9B%AE%E5%BD%95.tar.gz");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 2)]).toEqual([0x1f, 0x8b]);
  });
  it("rate limits repeated password attempts for a share token", async () => {
    vi.mocked(resolveShareToken).mockRejectedValue(new Error("密码错误"));

    let last: Response | null = null;
    for (let i = 0; i < 9; i++) {
      last = await route.GET(new Request(`http://local/api/share/token`, { headers: { "cf-connecting-ip": "203.0.113.45", "x-share-password": `bad${i}` } }), {
        params: Promise.resolve({ token: "share-token-rate-limit" }),
      });
    }

    expect(last?.status).toBe(429);
  });

  it.each(["GET", "HEAD", "POST"] as const)("uses only the share digest and client address in %s rate-limit keys", async (method) => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    const token = "private-share-token-0123456789";
    const digest = hashShareToken(token);
    const ip = "203.0.113.52";
    const post = method === "POST";
    const request = new Request(`https://local/api/share/${token}`, {
      method, headers: { "x-forwarded-for": ip, "x-share-password": "test-password" },
      body: post ? JSON.stringify({ password: "test-password" }) : undefined,
    });
    vi.mocked(post ? authorizeShareDownload : resolveShareToken).mockRejectedValueOnce(new Error("expired"));
    const store = vi.spyOn(getRateLimitStore(), "addAndGetWindow");
    // The password budget is reserved before the password is checked and settled after.
    const reserve = vi.spyOn(getRateLimitStore(), "reserveChallenge");
    const settle = vi.spyOn(getRateLimitStore(), "settleChallenge");
    try {
      await route[method](request, { params: Promise.resolve({ token }) });
      expect(store.mock.calls.map(([key]) => key)).toEqual([`share-access:${digest}:60/60000:${ip}`]);
      expect(reserve.mock.calls.map(([key]) => key)).toEqual([`share-password-client:${ip}`, `share-password:${digest}:${ip}`]);
      // A refused attempt is charged to both budgets.
      expect(settle.mock.calls.map(([key, , failed]) => [key, failed])).toEqual([
        [`share-password:${digest}:${ip}`, true], [`share-password-client:${ip}`, true],
      ]);
    } finally {
      store.mockRestore();
      reserve.mockRestore();
      settle.mockRestore();
    }
  });

  it("throttles password guesses per client address, not per share for everyone", async () => {
    // One proxy in front, as deployed: the address is the last X-Forwarded-For entry. An environment
    // file that trusts no proxy makes every client "unknown", and the two addresses below one client.
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    vi.mocked(resolveShareToken).mockRejectedValue(new Error("密码错误"));
    const token = "share-token-per-client-bucket-0123456789abcdef";
    const attempt = (ip: string, n: number) => route.GET(new Request("http://local/api/share/token", {
      headers: { "x-forwarded-for": ip, "x-share-password": `bad${n}` },
    }), { params: Promise.resolve({ token }) });

    let last: Response | null = null;
    for (let i = 0; i < 9; i++) last = await attempt("203.0.113.10", i);
    expect(last?.status).toBe(429);
    // A different client is still allowed to try: eight wrong guesses from one
    // address must not lock the share for everybody.
    const other = await attempt("203.0.113.11", 0);
    expect(other.status).not.toBe(429);
  });

  it("exchanges a password for a short-lived HttpOnly download credential", async () => {
    vi.mocked(authorizeShareDownload).mockResolvedValueOnce({ id: "share-password" } as never);
    const token = "share-token-password";

    const authorizeResponse = await route.POST(new Request(`https://local/api/share/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ password: "correct-password" }),
    }), {
      params: Promise.resolve({ token }),
    });

    expect(authorizeResponse.status).toBe(200);
    expect(authorizeShareDownload).toHaveBeenCalledWith(token, "correct-password", expect.any(Object));
    const cookie = authorizeResponse.headers.getSetCookie().find((value) => value.includes("share_download_ticket="));
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Path=/;");
    expect(cookie).toContain("Secure");

    vi.mocked(resolveShareToken).mockResolvedValueOnce({
      id: "share-password",
      storageNode: { id: "node_1", name: "本机存储", driver: "LOCAL", basePath: tempRoot },
      entryType: "FILE",
      path: "missing.txt",
      name: "missing.txt",
    } as never);
    await route.GET(new Request(`https://local/api/share/${token}`, { headers: { cookie: cookie! } }), {
      params: Promise.resolve({ token }),
    });
    expect(resolveShareToken).toHaveBeenCalledWith(
      token,
      undefined,
      expect.any(Object),
      // The download limit is judged by the route, which knows whether this browser was already counted.
      // allowPreview: only an inline request may open a preview-only link; this is a download. The
      // ticket also names the password it was issued for.
      expect.objectContaining({ authorizedShareId: "share-password", authorizedPasswordFingerprint: expect.any(String), allowPreview: false }),
    );
  });

  it("does not spend the guess budget on a right password (S3-P2-6)", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    const token = "share-token-unlock-budget-01";
    const unlock = (password: string) => route.POST(new Request(`https://local/api/share/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.77" },
      body: JSON.stringify({ password }),
    }), { params: Promise.resolve({ token }) });
    try {
      // Unlocking again and again used to lock the visitor out at the ninth time, like an attacker.
      vi.mocked(authorizeShareDownload).mockResolvedValue({ id: "share-unlock" } as never);
      for (let i = 0; i < 12; i++) expect((await unlock("right")).status).toBe(200);
      // Wrong passwords still run out after eight.
      vi.mocked(authorizeShareDownload).mockRejectedValue(new SharePasswordIncorrectError("wrong"));
      const statuses: number[] = [];
      for (let i = 0; i < 9; i++) statuses.push((await unlock(`bad${i}`)).status);
      expect(statuses.slice(0, 8).every((status) => status === 404)).toBe(true);
      expect(statuses[8]).toBe(429);
      // And the right password no longer gets through while the client is held off.
      vi.mocked(authorizeShareDownload).mockResolvedValue({ id: "share-unlock" } as never);
      expect((await unlock("right")).status).toBe(429);
    } finally {
      vi.mocked(authorizeShareDownload).mockReset();
    }
  });

  it.each([["withdrawn", "分享链接已撤销"], ["expired", "分享链接已过期"], ["unknown", "分享链接无效"]])(
    "[P3-8] sends a tab that follows a %s link's download back to the share's page, and a script its JSON", async (_kind, reason) => {
      const token = "share-token-withdrawn-0001";
      const params = { params: Promise.resolve({ token }) };
      const { NotFoundError } = await import("@/lib/errors");
      try {
        vi.mocked(resolveShareToken).mockRejectedValue(new NotFoundError(reason));
        for (const url of [`https://local/api/share/${token}`, `https://local/api/share/${token}?archive=1`]) {
          const tab = await route.GET(new Request(url, { headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } }), params);
          expect(tab.status).toBe(303);
          expect(tab.headers.get("location")).toBe(`/share/${token}`);
          const script = await route.GET(new Request(url, { headers: { "sec-fetch-dest": "empty" } }), params);
          expect(script.status).toBe(404);
          expect((await script.json()).message).toBe(reason);
        }
      } finally {
        vi.mocked(resolveShareToken).mockReset();
      }
    });

  it("sends a tab back to the password form when the unlock ran out (S3-P2-6)", async () => {
    const token = "share-token-relock-0001";
    const url = `https://local/api/share/${token}?inline=1`;
    const params = { params: Promise.resolve({ token }) };
    try {
      vi.mocked(resolveShareToken).mockRejectedValue(new SharePasswordRequiredError("需要访问密码"));
      // "Open file" in a new tab used to show the JSON of this refusal.
      const tab = await route.GET(new Request(url, { headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } }), params);
      expect(tab.status).toBe(303);
      expect(tab.headers.get("location")).toBe(`/share/${token}?relock=1`);
      // The page's own check before a download, and a script, get the refusal with a mark to act on.
      const check = await route.HEAD(new Request(url, { method: "HEAD", headers: { "sec-fetch-dest": "empty" } }), params);
      expect(check.status).toBe(404);
      expect(check.headers.get("x-share-locked")).toBe("1");
      const script = await route.GET(new Request(url, { headers: { "sec-fetch-dest": "empty" } }), params);
      expect(script.status).toBe(404);
      expect(script.headers.get("x-share-locked")).toBe("1");
      // A refusal that no password would change is not marked.
      vi.mocked(resolveShareToken).mockRejectedValue(new Error("expired"));
      const expired = await route.GET(new Request(url, { headers: { "sec-fetch-dest": "empty" } }), params);
      expect(expired.status).toBe(404);
      expect(expired.headers.get("x-share-locked")).toBeNull();
    } finally {
      vi.mocked(resolveShareToken).mockReset();
    }
  });

  it("renews the unlock each time it is used (S3-P2-6)", async () => {
    const token = "share-token-renew-0001";
    await writeFile(path.join(tempRoot, "report.txt"), "report");
    vi.mocked(resolveShareToken).mockResolvedValueOnce({
      id: "share-renew", storageNodeId: "node_1",
      storageNode: { id: "node_1", driver: "LOCAL", basePath: tempRoot },
      entryType: "FILE", path: "report.txt", name: "report.txt",
    } as never);
    const ticket = createShareDownloadTicket({ shareId: "share-renew", tokenHash: hashShareToken(token), passwordHash: null });
    const response = await route.GET(new Request(`https://local/api/share/${token}`, {
      headers: { cookie: `vcontrolhub_share_download_ticket=${encodeURIComponent(ticket)}` },
    }), { params: Promise.resolve({ token }) });
    expect(response.status).toBe(200);
    const renewed = response.headers.getSetCookie().find((value) => value.startsWith("vcontrolhub_share_download_ticket="));
    expect(renewed).toContain("Max-Age=1800");
    expect(renewed).toContain("HttpOnly");
    expect(renewed).toContain("Secure");
    await response.body?.cancel();
  });

  it("answers byte ranges and counts a played video once (S3-P2-7)", async () => {
    const token = "share-token-range-0001";
    await writeFile(path.join(tempRoot, "clip.mp4"), "0123456789");
    const share = {
      id: "share_range", storageNodeId: "node_1", maxDownloads: 1, accessCount: 0,
      storageNode: { id: "node_1", driver: "LOCAL", basePath: tempRoot },
      entryType: "FILE", path: "clip.mp4", name: "clip.mp4",
    };
    const get = (headers: Record<string, string>) => route.GET(
      new Request(`https://local/api/share/${token}?inline=1`, { headers }), { params: Promise.resolve({ token }) });
    vi.mocked(recordShareDownload).mockClear();
    traffic.mockClear();
    try {
      vi.mocked(resolveShareToken).mockResolvedValue(share as never);
      // The player's first request: the start of the file. It is the download that is counted.
      const first = await get({ range: "bytes=0-3" });
      expect(first.status).toBe(206);
      expect(first.headers.get("content-range")).toBe("bytes 0-3/10");
      expect(first.headers.get("content-length")).toBe("4");
      expect(first.headers.get("accept-ranges")).toBe("bytes");
      expect(await first.text()).toBe("0123");
      expect(recordShareDownload).toHaveBeenCalledTimes(1);
      const pass = first.headers.getSetCookie().find((value) => value.startsWith("vcontrolhub_share_view_pass="))!;
      expect(pass).toContain("HttpOnly");
      const cookie = pass.split(";")[0]!;

      // The one download the link allows is used up. The same browser plays on, seeks, and downloads the file.
      vi.mocked(resolveShareToken).mockResolvedValue({ ...share, accessCount: 1 } as never);
      const rest = await get({ range: "bytes=4-", cookie });
      expect(rest.status).toBe(206);
      expect(rest.headers.get("content-range")).toBe("bytes 4-9/10");
      expect(await rest.text()).toBe("456789");
      const tail = await get({ range: "bytes=-2", cookie });
      expect(tail.headers.get("content-range")).toBe("bytes 8-9/10");
      expect(await tail.text()).toBe("89");
      const whole = await get({ cookie });
      expect(whole.status).toBe(200);
      expect(whole.headers.get("content-range")).toBeNull();
      expect(await whole.text()).toBe("0123456789");
      // A range past the end is said so, and is no download.
      const beyond = await get({ range: "bytes=50-", cookie });
      expect(beyond.status).toBe(416);
      expect(beyond.headers.get("content-range")).toBe("bytes */10");
      expect(recordShareDownload).toHaveBeenCalledTimes(1);
      expect(traffic.mock.calls.map(([entry]) => entry.bytesSent)).toEqual([4, 6, 2, 10].map(BigInt));
      expect(traffic.mock.calls[0]![0].receipt).toBe(vi.mocked(recordShareDownload).mock.calls[0]![1]);
      expect(traffic.mock.calls.slice(1).every(([entry]) => !entry.receipt)).toBe(true);

      // Anyone else finds the limit reached, also when asking for a range in the middle.
      const navigation = await get({ "sec-fetch-dest": "document" });
      expect(navigation.status).toBe(303);
      expect(navigation.headers.get("location")).toBe(`/share/${token}`);
      const check = await route.HEAD(new Request(`https://local/api/share/${token}`, { method: "HEAD" }), { params: Promise.resolve({ token }) });
      expect(check.headers.get("x-share-exhausted")).toBe("1");
      expect((await get({})).status).toBe(404);
      expect((await get({ range: "bytes=4-" })).status).toBe(404);
      expect(recordShareDownload).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(resolveShareToken).mockReset();
    }
  });

  it("continues a counted download only with the signed pass, never by address and browser name (FR2-P2-3)", async () => {
    const token = "share-token-range-0002";
    await writeFile(path.join(tempRoot, "clip.mp4"), "0123456789");
    const node = { id: "node_1", driver: "LOCAL", basePath: tempRoot };
    const share = { id: "share_file", storageNodeId: "node_1", storageNode: node, entryType: "FILE", path: "clip.mp4", name: "clip.mp4", maxDownloads: 2, accessCount: 0 };
    // The same address and the same browser name on every request: what the access log used to match on.
    const client = { "user-agent": "VLC/3", "x-forwarded-for": "203.0.113.7" };
    const get = (headers: Record<string, string>) => route.GET(
      new Request(`https://local/api/share/${token}`, { headers: { ...client, ...headers } }), { params: Promise.resolve({ token }) });
    vi.mocked(recordShareDownload).mockClear();
    try {
      vi.mocked(resolveShareToken).mockResolvedValue(share as never);
      const first = await get({ range: "bytes=0-" });
      expect(first.status).toBe(206);
      await first.body?.cancel();
      expect(recordShareDownload).toHaveBeenCalledTimes(1);
      const cookie = first.headers.getSetCookie().find((value) => value.startsWith("vcontrolhub_share_view_pass="))!.split(";")[0]!;

      // A range inside the file without the pass is another download: it is counted, wherever it starts.
      vi.mocked(resolveShareToken).mockResolvedValue({ ...share, accessCount: 1 } as never);
      const second = await get({ range: "bytes=1-" });
      expect(second.status).toBe(206);
      expect(await second.text()).toBe("123456789");
      expect(recordShareDownload).toHaveBeenCalledTimes(2);

      // Both downloads are used up. `Range: bytes=1-` from the client that was just counted read the rest of
      // the file for six hours; it is refused now, like any other request without the pass.
      vi.mocked(resolveShareToken).mockResolvedValue({ ...share, accessCount: 2 } as never);
      for (const range of ["bytes=1-", "bytes=4-", "bytes=-2", "bytes=0-"]) {
        const refused = await get({ range });
        expect(refused.status).toBe(404);
        expect(refused.headers.get("content-range")).toBeNull();
      }
      expect((await get({})).status).toBe(404);
      // A pass somebody made up, or one signed for another link, is no pass.
      expect((await get({ range: "bytes=1-", cookie: "vcontrolhub_share_view_pass=forged.signature" })).status).toBe(404);
      expect(recordShareDownload).toHaveBeenCalledTimes(2);

      // The browser that holds the pass of a counted download plays on.
      const resumed = await get({ range: "bytes=1-", cookie });
      expect(resumed.status).toBe(206);
      expect(await resumed.text()).toBe("123456789");
      expect(recordShareDownload).toHaveBeenCalledTimes(2);
    } finally {
      vi.mocked(resolveShareToken).mockReset();
    }
  });

});
