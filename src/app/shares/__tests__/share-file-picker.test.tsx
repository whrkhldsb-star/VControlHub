import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ShareFilePicker } from "../share-file-picker";
import { api } from "@/lib/http/api-client";
import { isTouchTarget } from "@/test/ui-assertions";

const refresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

vi.mock("@/lib/i18n/use-locale", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/i18n/use-locale")>();
  const translations = await import("@/lib/i18n/translations");
  let currentLocale: "zh" | "en" = "zh";
  const buildT = () => (key: string, vars?: Record<string, string | number>) => translations.t(key, currentLocale, vars);
  const useI18nMock = vi.fn(() => ({
    locale: currentLocale,
    t: buildT(),
    setLocale: vi.fn(),
  }));
  (globalThis as { __setI18nLocale?: (l: "zh" | "en") => void }).__setI18nLocale = (l) => {
    currentLocale = l;
  };
  return {
    ...mod,
    useI18n: useI18nMock,
  };
});

const getMock = vi.mocked(api.get);
const postMock = vi.mocked(api.post);
const setI18nLocale = (locale: "zh" | "en") => {
  (globalThis as { __setI18nLocale?: (l: "zh" | "en") => void }).__setI18nLocale?.(locale);
};

const EMPTY = "当前目录没有可分享条目";

describe("ShareFilePicker", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    getMock.mockReset();
    postMock.mockReset();
    refresh.mockReset();
    // Reset i18n to default Chinese after a test that flipped to English
    setI18nLocale("zh");
  });
  it("does not call a folder empty when its listing could not be loaded", async () => {
    const user = userEvent.setup();
    getMock.mockRejectedValueOnce(new Error("存储节点不可达"));
    render(<ShareFilePicker nodes={[{id:"node_1",name:"Storage",driver:"LOCAL"}]} />);
    expect(await screen.findByText("存储节点不可达")).toBeInTheDocument();
    // "No files or folders here" under the reason said the opposite of it.
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();

    // Loaded again and really empty: now it says so.
    getMock.mockResolvedValueOnce({currentPath:"",nodeIdFilter:"node_1",folders:[],nodes:[],files:[]});
    await user.click(screen.getByRole("button",{name:/刷新当前目录/}));
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(screen.queryByText("存储节点不可达")).not.toBeInTheDocument();
  });
  it("keeps selections while browsing later file pages",async () => {
    const user = userEvent.setup();
    const response = (page:number,name:string) => ({currentPath:"",nodeIdFilter:"node_1",folders:[],nodes:[],pagination:{page,pageSize:100,totalItems:1208,totalPages:13},
      files:[{id:name,name,relativePath:name,entryType:"FILE",storageNodeId:"node_1"}]});
    getMock.mockResolvedValueOnce(response(1,"first.txt")).mockResolvedValueOnce(response(2,"later.txt"));
    render(<ShareFilePicker nodes={[{id:"node_1",name:"Storage",driver:"LOCAL"}]} />);
    await user.click(await screen.findByLabelText("选择文件 first.txt"));
    await user.click(screen.getByRole("button",{name:"下一页"}));
    await user.click(await screen.findByLabelText("选择文件 later.txt"));
    expect(screen.getByRole("heading",{name:"已选择 2 项"})).toBeVisible();
    expect(getMock.mock.calls[1]?.[0]).toBe("/api/files/list?nodeId=node_1&page=2&sync=0");
  });

  it("browses files in share center and creates links for selected folders and files", async () => {
    const user = userEvent.setup();
    getMock
      .mockResolvedValueOnce({
        currentPath: "",
        nodeIdFilter: "node_1",
        folders: [{ name: "photos", relativePath: "photos", storageNodeId: "node_1" }],
        files: [{ id: "file_1", name: "readme.txt", entryType: "FILE", relativePath: "readme.txt", sizeLabel: "1 KB", storageNodeId: "node_1", storageNodeName: "主存储" }],
        nodes: [{ id: "node_1", name: "主存储", driver: "LOCAL" }],
      });
    postMock
      .mockResolvedValueOnce({ token: "folder-token" })
      .mockResolvedValueOnce({ token: "file-token" });

    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    expect(await screen.findByRole("heading", { name: "在分享中心选择文件" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /文件管理/ })).not.toBeInTheDocument();

    await user.click(await screen.findByLabelText("选择文件夹 photos"));
    await user.click(screen.getByLabelText("选择文件 readme.txt"));
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/share-links", expect.any(Object)));
    expect(postMock.mock.calls[0]?.[1]).toMatchObject({ storageNodeId: "node_1", path: "photos", entryType: "DIRECTORY", name: "photos" });
    expect(postMock.mock.calls[1]?.[1]).toMatchObject({ storageNodeId: "node_1", path: "readme.txt", entryType: "FILE", name: "readme.txt" });
    expect(refresh).toHaveBeenCalled();

    const results = await screen.findByText("已创建，可直接复制：");
    const panel = results.closest("div");
    expect(panel).not.toBeNull();
    expect(within(panel as HTMLElement).getByText(/folder-token/)).toBeInTheDocument();
    expect(within(panel as HTMLElement).getByText(/file-token/)).toBeInTheDocument();
  });

  // The picker sent no policy at all, so every link it made never expired and had no password.
  const oneFile = () => getMock.mockResolvedValueOnce({
    currentPath: "", nodeIdFilter: "node_1", folders: [],
    files: [{ id: "file_1", name: "readme.txt", entryType: "FILE", relativePath: "readme.txt", sizeLabel: "1 KB", storageNodeId: "node_1" }],
    nodes: [{ id: "node_1", name: "主存储", driver: "LOCAL" }],
  });
  const sentBody = () => postMock.mock.calls[0]?.[1];

  it("creates links that expire in 24 hours unless told otherwise", async () => {
    const user = userEvent.setup();
    oneFile();
    postMock.mockResolvedValueOnce({ token: "file-token" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    expect(await screen.findByLabelText("有效期")).toHaveValue("24");
    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/share-links", expect.any(Object)));
    expect(sentBody()).toMatchObject({ path: "readme.txt", expiresInHours: 24 });
    expect(sentBody()).not.toHaveProperty("password");
    // What the link was made with is shown next to it.
    expect(await screen.findByText("24 小时后过期 · 无需密码")).toBeInTheDocument();
  });

  it("rejects zero and keeps a cleared download limit empty after blur", async () => {
    const user = userEvent.setup();
    oneFile();
    postMock.mockResolvedValueOnce({ token: "file-token" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);
    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    const field = screen.getByLabelText("最大下载次数（空=不限）");
    expect(field).toHaveValue("");
    await user.type(field, "0");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    expect(field).toHaveValue("0");
    expect(screen.getByText("最大下载次数必须是大于 0 的整数。")).toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();
    await user.clear(field);
    await user.tab();
    expect(field).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    await waitFor(() => expect(postMock).toHaveBeenCalledOnce());
    expect(sentBody()).not.toHaveProperty("maxDownloads");
  });

  it("sends the chosen expiry, password and download limit with the link", async () => {
    const user = userEvent.setup();
    oneFile();
    postMock.mockResolvedValueOnce({ token: "file-token" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    await user.selectOptions(screen.getByLabelText("有效期"), "168");
    await user.type(screen.getByLabelText("访问密码（可选）"), "s3cret");
    await user.clear(screen.getByLabelText("最大下载次数（空=不限）"));
    await user.type(screen.getByLabelText("最大下载次数（空=不限）"), "5");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/share-links", expect.any(Object)));
    expect(sentBody()).toMatchObject({ expiresInHours: 168, password: "s3cret", maxDownloads: 5 });
    // The password is for these links, not for whatever is shared next.
    await waitFor(() => expect(screen.getByLabelText("访问密码（可选）")).toHaveValue(""));
  });

  it("makes a permanent link only when never expires is chosen, and warns about it", async () => {
    const user = userEvent.setup();
    oneFile();
    postMock.mockResolvedValueOnce({ token: "file-token" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    await user.selectOptions(screen.getByLabelText("有效期"), "never");
    expect(screen.getByText(/永不过期的链接在手动撤销前一直有效/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/share-links", expect.any(Object)));
    expect(sentBody()).not.toHaveProperty("expiresInHours");
    expect(await screen.findByText("永不过期 · 无需密码")).toBeInTheDocument();
  });

  it("refuses a blank password before any link is created", async () => {
    const user = userEvent.setup();
    oneFile();
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    await user.click(await screen.findByLabelText("选择文件 readme.txt"));
    await user.type(screen.getByLabelText("访问密码（可选）"), "   ");
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    expect(await screen.findByText("访问密码不能只包含空格。")).toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();
  });

  // A folder share lists indexed files; when its subfolders could not all be indexed, say so.
  it("says when a folder share's file list may be partial", async () => {
    const user = userEvent.setup();
    getMock
      .mockResolvedValueOnce({ currentPath: "", nodeIdFilter: "node_1", folders: [{ name: "photos", relativePath: "photos", storageNodeId: "node_1" }], files: [], nodes: [] });
    postMock.mockResolvedValueOnce({ token: "folder-token", indexing: { directories: 300, partial: true, errorCount: 0, reasons: ["directoryLimit"] } });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);

    await user.click(await screen.findByLabelText("选择文件夹 photos"));
    expect(screen.getByText(/创建链接时会自动索引该文件夹的子文件夹/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));

    expect(await screen.findByText(/分享页列出的文件可能不完整/)).toBeInTheDocument();
  });

  it("renders English copy without mutating storage node names", async () => {
    setI18nLocale("en");
    getMock.mockResolvedValueOnce({
      currentPath: "",
      nodeIdFilter: "node_1",
      folders: [],
      files: [],
      nodes: [{ id: "node_1", name: "本机默认存储", driver: "LOCAL" }],
    });

    render(<ShareFilePicker nodes={[{ id: "node_1", name: "本机默认存储", driver: "LOCAL" }]} />);

    expect(await screen.findByRole("heading", { name: "Choose files in Shares" })).toBeInTheDocument();
    expect(screen.getByText("本机默认存储 · Local storage")).toBeInTheDocument();
    expect(await screen.findByText("No shareable items in this folder")).toBeInTheDocument();
    expect(screen.getByText("0 selected")).toBeInTheDocument();
    expect(screen.getByText("Select files or folders on the left")).toBeInTheDocument();
  });

  it("keeps successful links after a partial failure and retries only remaining selections", async () => {
    const user = userEvent.setup();
    getMock.mockResolvedValueOnce({
      currentPath: "", nodeIdFilter: "node_1", folders: [], nodes: [],
      files: ["first", "second"].map((name) => ({ id: name, name, relativePath: name, storageNodeId: "node_1", entryType: "FILE" })),
    });
    postMock.mockResolvedValueOnce({ token: "first-link" }).mockRejectedValueOnce(new Error("second failed"))
      .mockResolvedValueOnce({ token: "second-link" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "Storage" }]} />);
    await user.click(await screen.findByLabelText("选择文件 first"));
    await user.click(screen.getByLabelText("选择文件 second"));
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    expect(await screen.findByText("second failed")).toBeInTheDocument();
    expect(screen.getByText(/\/share\/first-link/)).toBeInTheDocument();
    expect(screen.getByLabelText("选择文件 first")).not.toBeChecked();
    expect(screen.getByLabelText("选择文件 second")).toBeChecked();
    expect(refresh).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    expect(await screen.findByText(/\/share\/second-link/)).toBeInTheDocument();
    expect(screen.getByText(/\/share\/first-link/)).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledOnce();
    expect(postMock).toHaveBeenCalledTimes(3);
    expect(postMock.mock.calls[2]?.[1]).toMatchObject({ path: "second" });
  });

  it("cancels manual refresh when the node changes and ignores its late response", async () => {
    const user = userEvent.setup();
    const listing = (nodeId: string, name: string) => ({
      currentPath: "", nodeIdFilter: nodeId, folders: [], nodes: [],
      files: [{ id: name, name, relativePath: name, storageNodeId: nodeId, entryType: "FILE" }],
    });
    let resolveOld!: (value: unknown) => void;
    let resolveNew!: (value: unknown) => void;
    getMock.mockResolvedValueOnce(listing("node_1", "initial"))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "First" }, { id: "node_2", name: "Second" }]} />);
    await screen.findByLabelText("选择文件 initial");
    await user.click(screen.getByRole("button", { name: "刷新当前目录" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "存储节点" }), "node_2");
    expect(getMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => { resolveOld(listing("node_1", "stale")); });
    expect(screen.queryByLabelText("选择文件 stale")).not.toBeInTheDocument();
    await act(async () => { resolveNew(listing("node_2", "current")); });
    expect(await screen.findByLabelText("选择文件 current")).toBeInTheDocument();
    expect(screen.queryByLabelText("选择文件 stale")).not.toBeInTheDocument();
  });

  it("does not claim clipboard success when browser access is denied", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    getMock.mockResolvedValueOnce({
      currentPath: "", nodeIdFilter: "node_1", folders: [], nodes: [],
      files: [{ id: "f", name: "file", relativePath: "file", storageNodeId: "node_1", entryType: "FILE" }],
    });
    postMock.mockResolvedValueOnce({ token: "copy-link" });
    render(<ShareFilePicker nodes={[{ id: "node_1", name: "Storage" }]} />);
    await user.click(await screen.findByLabelText("选择文件 file"));
    await user.click(screen.getByRole("button", { name: "创建分享链接" }));
    await user.click(await screen.findByRole("button", { name: "复制" }));
    expect(await screen.findByText("复制失败，请选择并复制链接")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "已复制" })).not.toBeInTheDocument();
    expect(screen.getByText(/\/share\/copy-link/)).toBeInTheDocument();
  });

  describe("touch targets (TR-022 R19.B mobile)", () => {
    function mockHeightsBySelector(measurements: Record<string, number>) {
      // jsdom reports getBoundingClientRect as 0x0. Control heights come from
      // design tokens (--control-height is 44px on touch screens), so report the
      // requested height for elements that are touch targets by construction.
      const height = Math.max(...Object.values(measurements));
      const original = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        if (isTouchTarget(this)) {
          return { x: 0, y: 0, top: 0, left: 0, right: height, bottom: height, width: height, height, toJSON: () => ({}) } as DOMRect;
        }
        return original.call(this);
      };
      return () => {
        Element.prototype.getBoundingClientRect = original;
      };
    }

    it("renders the refresh current folder button with at least 44px height", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        getMock.mockResolvedValueOnce({
          currentPath: "",
          nodeIdFilter: "node_1",
          folders: [],
          files: [],
          nodes: [{ id: "node_1", name: "主存储", driver: "LOCAL" }],
        });
        render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);
        const btn = await screen.findByRole("button", { name: "刷新当前目录" });
        expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the create share links primary button with at least 44px height", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        getMock.mockResolvedValueOnce({
          currentPath: "",
          nodeIdFilter: "node_1",
          folders: [],
          files: [],
          nodes: [{ id: "node_1", name: "主存储", driver: "LOCAL" }],
        });
        render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);
        const btn = await screen.findByRole("button", { name: "创建分享链接" });
        expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the clear text-only button with at least 44px height/width", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        getMock.mockResolvedValueOnce({
          currentPath: "",
          nodeIdFilter: "node_1",
          folders: [],
          files: [],
          nodes: [{ id: "node_1", name: "主存储", driver: "LOCAL" }],
        });
        render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);
        const btn = await screen.findByRole("button", { name: "清空" });
        expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(btn.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the root breadcrumb text-only button with at least 44px height/width", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        getMock.mockResolvedValueOnce({
          currentPath: "",
          nodeIdFilter: "node_1",
          folders: [],
          files: [],
          nodes: [{ id: "node_1", name: "主存储", driver: "LOCAL" }],
        });
        render(<ShareFilePicker nodes={[{ id: "node_1", name: "主存储", driver: "LOCAL" }]} />);
        const btn = await screen.findByRole("button", { name: "根目录" });
        expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(btn.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });
  });
});
