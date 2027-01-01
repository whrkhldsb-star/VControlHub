import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  peekShareToken: vi.fn(),
  listShareDirectoryFiles: vi.fn(),
  verifyShareDownloadTicket: vi.fn(),
  readShareViewPass: vi.fn(),
  checkRateLimitAsync: vi.fn(async () => ({ allowed: true })),
  requestHeaders: { "x-forwarded-for": "203.0.113.9" } as Record<string, string>,
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers(mocks.requestHeaders)),
  cookies: vi.fn(async () => ({ get: () => ({ value: "ticket" }) })),
}));
vi.mock("@/lib/share-link/service", () => ({
  peekShareToken: mocks.peekShareToken,
  listShareDirectoryFiles: mocks.listShareDirectoryFiles,
  SHARE_DIRECTORY_LIST_LIMIT: 1000,
  hashShareToken: (token: string) => `hash:${token}`,
}));
vi.mock("@/lib/share-link/download", () => ({ canArchiveShare: (node: { driver: string }) => node.driver === "LOCAL" }));
vi.mock("@/lib/share-link/download-ticket", () => ({
  getShareDownloadTicketCookieName: () => "share_ticket",
  getShareViewPassCookieName: () => "share_view",
  readShareViewPass: mocks.readShareViewPass,
  verifyShareDownloadTicket: mocks.verifyShareDownloadTicket,
  // The page reads the grant (share and password fingerprint) through the same stub.
  readShareDownloadTicket: (...args: [string, string]) => {
    const shareId = mocks.verifyShareDownloadTicket(...args);
    return shareId ? { shareId, passwordFingerprint: "fingerprint" } : null;
  },
}));
// The real client-IP rule (TRUSTED_PROXY_HOPS, default 1); only the store is stubbed.
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  checkRateLimitAsync: mocks.checkRateLimitAsync,
}));
vi.mock("@/lib/i18n/translations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n/translations")>()),
  getServerLocale: async () => "zh",
}));
vi.mock("../share-password-gate", () => ({
  SharePasswordGate: (props: Record<string, string>) => (
    <div data-testid="password-gate" data-label={props.label} data-submit={props.submitLabel} data-failed={props.failedLabel} data-network={props.networkLabel} />
  ),
}));

const { default: SharePage } = await import("../page");

const directoryShare = {
  id: "share-1",
  entryType: "DIRECTORY",
  name: "photos",
  path: "team/photos",
  storageNodeId: "node-1",
  storageNode: { name: "node", basePath: "/srv", driver: "LOCAL" },
  permissionLevel: "download",
  expiresAt: null,
  hasPassword: true,
};

describe("share page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readShareViewPass.mockReturnValue(null);
    mocks.requestHeaders = { "x-forwarded-for": "203.0.113.9" };
    mocks.listShareDirectoryFiles.mockResolvedValue([
      { id: "f-1", name: "a.jpg", relativePath: "team/photos/a.jpg", size: BigInt(10), mimeType: "image/jpeg", updatedAt: new Date("2026-10-18T00:00:00Z") },
    ]);
  });

  it("shows the reason for a spent link without listing private files or offering a download", async () => {
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, locked: false, maxDownloads: 1, accessCount: 1 });
    mocks.readShareViewPass.mockReturnValueOnce(null);
    render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));
    expect(screen.getByText("无法访问该分享")).toBeInTheDocument();
    expect(screen.getByText(/下载次数已用完，请联系分享者获取新链接/)).toBeInTheDocument();
    expect(mocks.listShareDirectoryFiles).not.toHaveBeenCalled();
    expect(screen.queryByText("允许下载")).toBeNull();
  });

  it("still offers the file to a browser already counted for that path", async () => {
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, entryType: "FILE", locked: false, maxDownloads: 1, accessCount: 1 });
    mocks.readShareViewPass.mockReturnValueOnce({ shareId: "share-1", covers: (_id: string, path: string) => path === directoryShare.path });
    render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));
    expect(screen.getByText("下载文件")).toBeInTheDocument();
  });

  it("shows a shared photo that may be downloaded, and leaves one with a download limit to a press: a look counts as one", async () => {
    const photo = { ...directoryShare, entryType: "FILE", name: "beach.jpg", path: "team/photos/beach.jpg", hasPassword: false, locked: false, accessCount: 0 };
    mocks.peekShareToken.mockResolvedValue({ ...photo, maxDownloads: null });
    const view = render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));
    expect(screen.getByRole("img", { name: "beach.jpg" })).toHaveAttribute("src", "/api/share/tok?inline=1");
    expect(screen.getByText("下载文件")).toBeInTheDocument();
    view.unmount();

    for (const share of [{ ...photo, maxDownloads: 3 }, { ...photo, maxDownloads: null, locked: true }, { ...photo, maxDownloads: null, name: "notes.pdf", path: "team/notes.pdf" }]) {
      mocks.peekShareToken.mockResolvedValue(share);
      const other = render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));
      expect(screen.queryByRole("img")).toBeNull();
      other.unmount();
    }
  });

  it("opens audio in a same-origin player and waits for a click under a download limit", async () => {
    const params = Promise.resolve({ token: "tok" });
    const file = { ...directoryShare, entryType: "FILE", locked: false, name: "Talk", path: "private/talk.mp3", accessCount: 0 };
    mocks.peekShareToken.mockResolvedValue({ ...file, maxDownloads: null });
    const initial = render(await SharePage({ params }));
    expect(document.querySelector("audio")).toHaveAttribute("src", "/api/share/tok?inline=1");
    expect(screen.getByRole("link", { name: "打开文件" })).toHaveAttribute("href", "/share/tok?play=1");
    initial.unmount();

    mocks.peekShareToken.mockResolvedValue({ ...file, maxDownloads: 1 });
    const limited = render(await SharePage({ params }));
    expect(document.querySelector("audio, video")).toBeNull();
    expect(screen.getByRole("link", { name: "打开文件" })).toHaveAttribute("href", "/share/tok?play=1");
    limited.unmount();

    render(await SharePage({ params, searchParams: Promise.resolve({ play: "1" }) }));
    expect(document.querySelector("audio[controls]")).toHaveAttribute("src", "/api/share/tok?inline=1");
    expect(document.querySelector("video")).toBeNull();
    expect(screen.getByRole("link", { name: "返回分享页" })).toHaveAttribute("href", "/share/tok");
    expect(document.body.innerHTML).not.toContain("private/");
  });

  it("keeps playback behind the password gate when the unlock expires", async () => {
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, entryType: "FILE", locked: true, name: "talk.mp3", path: "" });
    render(await SharePage({ params: Promise.resolve({ token: "tok" }), searchParams: Promise.resolve({ play: "1" }) }));
    expect(screen.getByTestId("password-gate").dataset.submit).toBe("解锁");
    expect(document.querySelector("audio, video")).toBeNull();
  });

  it("plays only visible folder media and preserves the folder and cursor in both directions", async () => {
    const params = Promise.resolve({ token: "tok" });
    const query = { folder: "day 1", after: "cursor" };
    const name = "a&b.mp4", child = query.folder + "/" + name;
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, locked: false, permissionLevel: "preview" });
    mocks.listShareDirectoryFiles.mockResolvedValue([{ id: "clip", name, entryType: "FILE", relativePath: "team/photos/" + child, size: BigInt(10) }]);
    const folder = render(await SharePage({ params, searchParams: Promise.resolve(query) }));
    expect(screen.getByRole("link", { name: "查看" })).toHaveAttribute("href", "/share/tok?folder=day+1&after=cursor&play=day+1%2Fa%26b.mp4");
    folder.unmount();

    const tab = render(await SharePage({ params, searchParams: Promise.resolve({ ...query, play: child }) }));
    expect(document.querySelector("video[controls]")).toHaveAttribute("src", "/api/share/tok/files?file=day%201%2Fa%26b.mp4&inline=1");
    expect(screen.getByRole("button", { name: "原画" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "高清 720p" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "省流 480p" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("link", { name: "返回分享页" })).toHaveAttribute("href", "/share/tok?folder=day+1&after=cursor");
    expect(document.querySelector("a[download]")).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/team(?:\/|%2F)photos/i);
    tab.unmount();

    render(await SharePage({ params, searchParams: Promise.resolve({ ...query, play: "other.mp3" }) }));
    expect(document.querySelector("audio, video")).toBeNull();
  });

  it.each(["", "TEAM/PHOTOS/"])("reopens only counted media in a spent folder rooted at '%s'", async path => {
    const params = Promise.resolve({ token: "tok" });
    const prefix = path.toLowerCase();
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, path, locked: false, maxDownloads: 1, accessCount: 1 });
    mocks.listShareDirectoryFiles.mockResolvedValue(["a.wav", "b.wav"].map(name => ({
      id: name, name, entryType: "FILE", relativePath: prefix + name, size: BigInt(10),
    })));
    mocks.readShareViewPass.mockReturnValue({
      shareId: "share-1", paths: ["a"], covers: (_id: string, target: string) => target === prefix + "a.wav",
    });
    const tab = render(await SharePage({ params, searchParams: Promise.resolve({ play: "a.wav" }) }));
    expect(document.querySelector("audio")).toHaveAttribute("src", "/api/share/tok/files?file=a.wav&inline=1");
    tab.unmount();
    render(await SharePage({ params, searchParams: Promise.resolve({ play: "b.wav" }) }));
    expect(document.querySelector("audio")).toBeNull();
    expect(screen.getByRole("link", { name: "打开文件" })).toHaveAttribute("href", "/share/tok?play=a.wav");
    expect(screen.queryByText("b.wav")).toBeNull();
  });

  it("limits a spent folder to the child this browser already opened", async () => {
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, locked: false, maxDownloads: 1, accessCount: 1 });
    mocks.listShareDirectoryFiles.mockResolvedValueOnce(["a.jpg", "b.jpg"].map(name => ({
      id: name, name, relativePath: "team/photos/" + name, size: BigInt(10),
    })));
    mocks.readShareViewPass.mockReturnValueOnce({ shareId: "share-1", paths: ["a"], covers: (_id: string, path: string) => path === "team/photos/a.jpg" });
    render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));
    expect(screen.getByText("a.jpg")).toBeInTheDocument();
    expect(screen.queryByText("b.jpg")).toBeNull();
    expect(document.querySelector('a[href*="archive=1"]')).toBeNull();
  });

  it("navigates by share-relative folder and offers no unsupported archive", async () => {
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, locked: false, storageNode: { driver: "SFTP" } });
    mocks.listShareDirectoryFiles.mockResolvedValueOnce([
      { id: "dir", name: "day 1", entryType: "DIRECTORY", relativePath: "team/photos/day 1" },
    ]);
    const params = Promise.resolve({ token: "tok" });
    const view = render(await SharePage({ params }));
    expect(screen.getByRole("link", { name: "day 1" })).toHaveAttribute("href", "/share/tok?folder=day+1");
    expect(screen.getByText("每页最多显示 1000 项")).toBeVisible();
    expect(document.querySelector('a[href*="archive=1"]')).toBeNull();
    view.unmount();
    mocks.listShareDirectoryFiles.mockResolvedValueOnce([
      { id: "photo", name: "pic.jpg", entryType: "FILE", relativePath: "team/photos/day 1/pic.jpg", size: BigInt(1) },
    ]);
    render(await SharePage({ params, searchParams: Promise.resolve({ folder: "day 1", after: "cursor" }) }));
    expect(mocks.listShareDirectoryFiles).toHaveBeenLastCalledWith(expect.objectContaining({ path: "team/photos" }), { folder: "day 1", after: "cursor" });
    expect(screen.getByRole("link", { name: "返回上级目录" })).toHaveAttribute("href", "/share/tok");
    expect(screen.getByRole("link", { name: "回到首页" })).toHaveAttribute("href", "/share/tok?folder=day+1");
    expect(document.querySelector('a[href="/api/share/tok/files?file=day%201%2Fpic.jpg"]')).not.toBeNull();
  });

  it("opens a preview-only child inline with no file or archive download", async () => {
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, locked: false, permissionLevel: "preview" });
    render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));
    expect(document.querySelector('a[href="/api/share/tok/files?file=a.jpg&inline=1"]')).not.toBeNull();
    expect(document.querySelector('a[href="/api/share/tok/files?file=a.jpg"], a[href*="archive=1"]')).toBeNull();
  });

  it("opens a password-protected folder once the visitor holds a valid ticket", async () => {
    mocks.verifyShareDownloadTicket.mockReturnValue("share-1");
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, locked: false });

    render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));

    expect(mocks.peekShareToken).toHaveBeenCalledWith("tok", expect.objectContaining({ authorizedShareId: "share-1" }));
    expect(screen.queryByTestId("password-gate")).toBeNull();
    expect(screen.getByText("a.jpg")).toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/team(?:\/|%2F)photos/i);
    expect(document.querySelector('a[href="/api/share/tok/files?file=a.jpg"]')).not.toBeNull();
  });

  it("counts and logs a visitor by the address the proxy saw, not the one the visitor wrote", async () => {
    // The first X-Forwarded-For entry is whatever the client sent: a new
    // value per request slipped past the per-IP limit and forged the log.
    mocks.requestHeaders = { "x-forwarded-for": "198.51.100.77, 203.0.113.9" };
    mocks.verifyShareDownloadTicket.mockReturnValue("share-1");
    mocks.peekShareToken.mockResolvedValue({ ...directoryShare, locked: false });

    render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));

    expect(mocks.checkRateLimitAsync).toHaveBeenCalledWith("share-page:203.0.113.9", expect.anything());
    expect(mocks.peekShareToken).toHaveBeenCalledWith("tok", expect.objectContaining({ ip: "203.0.113.9" }));
  });

  it("keeps it behind the password gate without one", async () => {
    mocks.verifyShareDownloadTicket.mockReturnValue(null);
    mocks.peekShareToken.mockResolvedValue({ id: "share-1", entryType: "DIRECTORY", name: "photos", permissionLevel: "download", expiresAt: null, hasPassword: true, locked: true });

    render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));

    expect(screen.getByTestId("password-gate")).toBeInTheDocument();
    expect(mocks.listShareDirectoryFiles).not.toHaveBeenCalled();
    expect(screen.queryByText("a.jpg")).toBeNull();
  });

  it("words the gate for what the password opens", async () => {
    // For a folder the password opens the list of its files; the gate said "Download file" and, when the
    // password was wrong, "Download failed".
    mocks.verifyShareDownloadTicket.mockReturnValue(null);
    mocks.peekShareToken.mockResolvedValue({ id: "share-1", entryType: "DIRECTORY", name: "photos", permissionLevel: "download", expiresAt: null, hasPassword: true, locked: true });
    const folder = render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));
    const gate = screen.getByTestId("password-gate");
    expect(gate.dataset.submit).toBe("解锁");
    expect(gate.dataset.label).toBe("此分享链接需要密码访问，请输入密码查看文件列表");
    expect(gate.dataset.failed).toBe("解锁失败");
    // What to say when nothing answers comes from the page, in its language: the gate has no dictionary.
    expect(gate.dataset.network).toBe("无法连接到服务器，请检查网络后重试");
    folder.unmount();

    mocks.peekShareToken.mockResolvedValue({ id: "share-2", entryType: "FILE", name: "a.zip", permissionLevel: "download", expiresAt: null, hasPassword: true, locked: true });
    render(await SharePage({ params: Promise.resolve({ token: "tok" }) }));
    expect(screen.getByTestId("password-gate").dataset.submit).toBe("下载文件");
  });
});
