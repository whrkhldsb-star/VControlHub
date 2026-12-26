import type { ComponentProps } from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { copyText } from "@/lib/ui/clipboard";
import { SnippetList } from "../snippet-list-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { isTouchTarget } from "@/test/ui-assertions";

// The unsaved-changes guard of the dialog asks the router before a navigation (S5-P2).
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() } }));
vi.mock("@/lib/ui/clipboard", () => ({ copyText: vi.fn() }));

const snippets = [
  {
    id: "snip-1",
    title: "部署脚本",
    content: "npm run build",
    language: "bash",
    description: "构建命令",
    tags: ["deploy"],
    isPrivate: false,
  },
];

const previewA = { id: "snip-a", title: "Original A", language: "bash", description: "", tags: [], isPrivate: false };
const previewB = { ...previewA, id: "snip-b", title: "Original B" };
const previews = [previewA, previewB];

function copyButton(title: string) {
  const card = screen.getByRole("heading", { name: title }).closest<HTMLElement>("[data-card]")!;
  return within(card).getByRole("button", { name: "复制" });
}

function renderList(rows: ComponentProps<typeof SnippetList>["snippets"] = snippets) {
  return render(<SnippetList snippets={rows} header={{ title: "代码片段库" }} />);
}

/** A row's actions open from its "⋯" button, named after the row. */
async function chooseRowAction(actor: Pick<typeof userEvent, "click">, row: string, action: string) {
  await actor.click(screen.getByRole("button", { name: `${row} 的更多操作` }));
  await actor.click(await screen.findByRole("menuitem", { name: action }));
}

describe("SnippetList", () => {
  it("offers the starter shelf without management actions to a command creator", async () => {
    render(<SnippetList snippets={[]} canManage={false} canRun header={{ title: "Library" }} />, { locale: "en" });
    expect(screen.queryByRole("button", { name: "New snippet" })).toBeNull();
    expect(screen.queryByText("Save to my snippets")).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: "PowerShell" }));
    const card = screen.getByText("Inspect Windows volumes").closest("article")!;
    expect(within(card).getByRole("link", { name: "Run on servers…" })).toHaveAttribute("href", "/commands?snippetId=starter%3Awindows-disk-usage");
    expect(api.post).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    window.history.replaceState({}, "", "/snippets");
    vi.resetAllMocks();
    vi.mocked(api.get).mockResolvedValue({});
    vi.mocked(copyText).mockResolvedValue(true);
  });

  it("shows a visible label for snippet search and filters by label-based input", async () => {
    renderList();

    expect(screen.getByText("搜索代码片段")).toBeInTheDocument();
    const searchInput = screen.getByRole("searchbox", { name: "搜索代码片段" });
    expect(searchInput).toHaveAttribute("placeholder", "标题、内容、标签…");

    await userEvent.type(searchInput, "missing");

    expect(screen.getByText("无匹配结果")).toBeInTheDocument();
    expect(screen.queryByText("部署脚本")).not.toBeInTheDocument();
  });

  it("says how many snippets it shows once, beside the list's title", () => {
    renderList();
    // The toolbar repeated it as "1 条" next to the list's own count.
    expect(screen.getByRole("heading", { name: "代码片段" }).parentElement).toHaveTextContent("1");
    expect(screen.queryByText("1 条")).not.toBeInTheDocument();
    expect(screen.getByLabelText("按语言过滤")).toHaveValue("ALL");
  });

  it("uses an accessible confirmation dialog instead of native confirm before deleting", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    renderList();

    await chooseRowAction(userEvent, "部署脚本", "删除");

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "删除代码片段" })).toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it("deletes only after modal confirmation and shows success feedback", async () => {
    renderList();

    await chooseRowAction(userEvent, "部署脚本", "删除");
    await userEvent.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/snippets?id=snip-1"));
    expect(screen.queryByText("部署脚本")).not.toBeInTheDocument();
    expect(screen.getByText("代码片段已删除")).toBeInTheDocument();
  });

  it("keeps the dialog open and displays API errors", async () => {
    vi.mocked(api.delete).mockRejectedValueOnce(new Error("删除失败"));
    renderList();

    await chooseRowAction(userEvent, "部署脚本", "删除");
    await userEvent.click(screen.getByRole("button", { name: "确认删除" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("删除失败");
    expect(screen.getByRole("dialog", { name: "删除代码片段" })).toBeInTheDocument();
    expect(screen.getAllByText("部署脚本").length).toBeGreaterThanOrEqual(1);
  });

  describe("touch targets (TR-022 R18 mobile)", () => {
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

    it("renders list card action buttons with at least 44px height/width", () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        renderList();
        for (const label of ["复制", "部署脚本 的更多操作"]) {
          const btn = screen.getByRole("button", { name: label });
          const rect = btn.getBoundingClientRect();
          expect(rect.height).toBeGreaterThanOrEqual(44);
          expect(rect.width).toBeGreaterThanOrEqual(44);
        }
      } finally {
        restore();
      }
    });

    it("renders the new-snippet trigger with at least 44px height", () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        renderList();
        const btn = screen.getByRole("button", { name: /新建片段/ });
        expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the create-snippet modal with at least 44px height for primary action + cancel", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        const actor = userEvent.setup();
        renderList();
        await actor.click(screen.getByRole("button", { name: /新建片段/ }));

        const dialog = await screen.findByRole("dialog", { name: "新建代码片段" });
        expect(within(dialog).getByRole("button", { name: "创建" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(within(dialog).getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the delete-confirm dialog buttons with at least 44px height", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        const actor = userEvent.setup();
        renderList();
        await chooseRowAction(actor, "部署脚本", "删除");
        const dialog = await screen.findByRole("dialog", { name: "删除代码片段" });
        expect(within(dialog).getByRole("button", { name: "确认删除" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(within(dialog).getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });
  });

  it("finds a word past the 240-character preview through the server's full-text match", async () => {
    // The list carries a preview only; matching it locally missed the rest.
    const long = { id: "snip-long", title: "Long plain note", contentPreview: `${"A".repeat(240)}…`, contentLength: 400, language: "text", description: null, tags: [], isPrivate: false };
    vi.mocked(api.get).mockImplementation(async (url: unknown) =>
      (String(url).startsWith("/api/snippets?q=needle_after_preview") ? { snippets: [{ id: "snip-long" }] } : {}));
    renderList([...snippets, long]);
    await userEvent.type(screen.getByRole("searchbox", { name: "搜索代码片段" }), "needle_after_preview");
    expect(await screen.findByText("Long plain note")).toBeInTheDocument();
    expect(screen.queryByText("部署脚本")).not.toBeInTheDocument();
  });

  it("says the full-text search failed instead of reporting no matches, and retries it", async () => {
    // The failure was swallowed: the preview-only filter was shown as the
    // result ("no matches"), hiding a snippet that matched further down.
    const long = { id: "snip-long", title: "Long plain note", contentPreview: `${"A".repeat(240)}…`, contentLength: 400, language: "text", description: null, tags: [], isPrivate: false };
    let fail = true;
    vi.mocked(api.get).mockImplementation(async (url: unknown) => {
      if (!String(url).startsWith("/api/snippets?q=needle_after_preview")) return {};
      if (fail) throw new Error("search unavailable");
      return { snippets: [{ id: "snip-long" }] };
    });
    renderList([...snippets, long]);
    await userEvent.type(screen.getByRole("searchbox", { name: "搜索代码片段" }), "needle_after_preview");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("全文搜索失败");
    expect(screen.queryByText("无匹配结果")).not.toBeInTheDocument();

    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "重试" }));
    expect(await screen.findByText("Long plain note")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reads the current body for editing a new full-text match, even after an older body was cached", async () => {
    vi.mocked(api.get).mockImplementation(async (url: unknown) => String(url).includes("?q=")
      ? { snippets: [{ id: "snip-1", title: "Current", language: "bash", description: "", tags: [], isPrivate: false, contentPreview: "updated" }] }
      : { snippet: { ...snippets[0], title: "Current", content: "updated script" } });
    renderList();
    await userEvent.type(screen.getByRole("searchbox", { name: "搜索代码片段" }), "updated");
    await screen.findByText("Current");
    await chooseRowAction(userEvent, "Current", "编辑");
    expect(await screen.findByDisplayValue("updated script")).toBeInTheDocument();
  });

  it("an edit that clears the description and every tag sends the clears", async () => {
    // Left out of a PATCH, both kept their old values while the save "succeeded".
    vi.mocked(api.patch).mockResolvedValue({ snippet: { ...snippets[0], description: null, tags: [] } });
    renderList();
    await chooseRowAction(userEvent, "部署脚本", "编辑");
    const dialog = await screen.findByRole("dialog");
    await userEvent.clear(within(dialog).getByLabelText("语言"));
    await userEvent.clear(within(dialog).getByLabelText("描述（可选）"));
    await userEvent.clear(within(dialog).getByLabelText("标签（用逗号分隔）"));
    await userEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/snippets", expect.objectContaining({
      id: "snip-1", language: "text", description: "", tags: [],
    })));
  });

  it("opens the editor for the last snippet clicked, even if an earlier one loads later", async () => {
    // A's details arrived after B's editor opened and swapped the record
    // under it: B's text was then saved into A.
    const user = userEvent.setup();
    const first = Promise.withResolvers<unknown>();
    const second = { snippet: { ...previewB, content: "b body" } };
    vi.mocked(api.patch).mockResolvedValue(second);
    vi.mocked(api.get).mockReturnValueOnce(first.promise).mockResolvedValueOnce(second);
    renderList(previews);

    await chooseRowAction(user, "Original A", "编辑");
    await chooseRowAction(user, "Original B", "编辑");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByDisplayValue("Original B")).toBeInTheDocument();
    await act(async () => first.resolve({ snippet: { ...previewA, content: "a body" } }));
    expect(screen.queryByText("a body")).not.toBeInTheDocument();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存" }));
    expect(api.patch).toHaveBeenCalledWith("/api/snippets", expect.objectContaining({ id: "snip-b", title: "Original B" }));
  });

  it("copies only the latest selection and reuses its full body", async () => {
    const first = Promise.withResolvers<unknown>();
    vi.mocked(api.get).mockReturnValueOnce(first.promise).mockResolvedValueOnce({ snippet: { ...previewB, content: "b body" } });
    renderList(previews);
    await userEvent.click(copyButton(previewA.title));
    await userEvent.click(copyButton(previewB.title));
    await act(async () => first.resolve({ snippet: { ...previewA, content: "old body" } }));
    expect(copyText).toHaveBeenCalledExactlyOnceWith("b body");
    expect(screen.getByText("已复制到剪贴板")).toBeInTheDocument();
    expect(screen.queryByText("old body")).not.toBeInTheDocument();
    await userEvent.click(copyButton(previewB.title));
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(copyText).toHaveBeenCalledTimes(2);
    expect(copyText).toHaveBeenLastCalledWith("b body");
  });

  it("never restores an old body over a saved edit when a copy finishes late", async () => {
    const first = Promise.withResolvers<unknown>();
    vi.mocked(api.get).mockReturnValueOnce(first.promise).mockResolvedValueOnce({ snippet: { ...previewA, content: "old" } });
    vi.mocked(api.patch).mockResolvedValueOnce({ snippet: { ...previewA, content: "new" } });
    renderList([previewA]);
    await userEvent.click(screen.getByRole("button", { name: "复制" }));
    await chooseRowAction(userEvent, previewA.title, "编辑");
    const field = await screen.findByLabelText("内容");
    await userEvent.clear(field);
    await userEvent.type(field, "new");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText("new");
    await act(async () => first.resolve({ snippet: { ...previewA, content: "old" } }));
    expect(copyText).not.toHaveBeenCalled();
    await chooseRowAction(userEvent, previewA.title, "编辑");
    expect(await screen.findByLabelText("内容")).toHaveValue("new");
  });

  it("ignores an edit request that returns after the row was deleted", async () => {
    const first = Promise.withResolvers<unknown>();
    vi.mocked(api.get).mockReturnValueOnce(first.promise);
    renderList(previews);
    await chooseRowAction(userEvent, "Original A", "编辑");
    await chooseRowAction(userEvent, "Original A", "删除");
    await userEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await screen.findByText("代码片段已删除");
    await act(async () => first.resolve({ snippet: { ...previewA, content: "old" } }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("ignores stale read errors when a new form takes over", async () => {
    const first = Promise.withResolvers<unknown>();
    vi.mocked(api.get).mockReturnValueOnce(first.promise);
    renderList(previews);
    await chooseRowAction(userEvent, "Original A", "编辑");
    await userEvent.click(screen.getByRole("button", { name: "新建片段" }));
    await act(async () => first.reject(new Error("late")));
    expect(screen.getByRole("dialog", { name: "新建代码片段" })).toBeInTheDocument();
    expect(screen.queryByText("加载代码片段失败")).not.toBeInTheDocument();
  });

  it("abandons a pending copy when leaving the page", async () => {
    const first = Promise.withResolvers<unknown>();
    vi.mocked(api.get).mockReturnValueOnce(first.promise);
    const view = renderList([previewA]);
    await userEvent.click(screen.getByRole("button", { name: "复制" }));
    view.unmount();
    expect(vi.mocked(api.get).mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => first.resolve({ snippet: { ...previewA, content: "old" } }));
    expect(copyText).not.toHaveBeenCalled();
  });

  it("reports a refused copy only for the current request", async () => {
    const first = Promise.withResolvers<boolean>();
    vi.mocked(copyText).mockReturnValueOnce(first.promise).mockResolvedValueOnce(false);
    renderList(previews.map(row => ({ ...row, content: row.title })));
    await userEvent.click(copyButton(previewA.title));
    // A second click is still waiting to write when the reader chooses B.
    await userEvent.click(copyButton(previewA.title));
    await userEvent.click(copyButton(previewB.title));
    expect(copyText).toHaveBeenCalledExactlyOnceWith("Original A");
    await act(async () => first.resolve(true));
    expect(copyText).toHaveBeenCalledTimes(2);
    expect(copyText).toHaveBeenLastCalledWith("Original B");
    expect(await screen.findByText("复制失败，请手动复制")).toBeInTheDocument();
    expect(screen.queryByText("已复制到剪贴板")).not.toBeInTheDocument();
  });

  it("keeps a saved search-only row current when refreshing full-text matches fails", async () => {
    const match = { ...previewA, title: "Other page", contentPreview: "match before" };
    vi.mocked(api.get)
      .mockResolvedValueOnce({ snippets: [match] })
      .mockResolvedValueOnce({ snippet: { ...match, content: "match before" } })
      .mockRejectedValueOnce(new Error("search unavailable"));
    vi.mocked(api.patch).mockResolvedValueOnce({ snippet: { ...match, content: "match after" } });
    renderList();
    const search = screen.getByRole("searchbox", { name: "搜索代码片段" });
    fireEvent.change(search, { target: { value: "match" } });
    await screen.findByText("Other page");
    await chooseRowAction(userEvent, match.title, "编辑");
    const field = await screen.findByLabelText("内容");
    await userEvent.clear(field);
    await userEvent.type(field, "match after");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText("全文搜索失败", { exact: false });
    expect(screen.getByText("match after")).toBeInTheDocument();
    await userEvent.clear(search);
    expect(screen.getByText("match after")).toBeInTheDocument();
  });
});
