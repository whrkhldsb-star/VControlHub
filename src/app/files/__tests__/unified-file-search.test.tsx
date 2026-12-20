import { useState } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/files",
  useSearchParams: () => new URLSearchParams(),
}));

import { UnifiedFileSearch } from "../unified-file-search";
import { FilesSearchClient } from "../search/files-search-client";

it("searches all files by default and keeps the exact filename, scope and selected node in the drive URL", () => {
  const node = { id: "node_2", name: "杭州", driver: "LOCAL" };
  renderWithI18n(<FilesSearchClient nodes={[node]} />, { locale: "zh" });
  const query = "会议 & 车票 2026.txt";
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: query } });
  const submit = (expected: Record<string, string>) => {
    push.mockClear();
    fireEvent.submit(search.closest("form")!);
    const url = new URL(push.mock.calls[0]![0], "https://drive.test");
    expect(url.pathname).toBe("/files");
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: query, ...expected });
  };
  submit({ scope: "all" });
  const nodes = screen.getByRole("combobox");
  fireEvent.change(nodes, { target: { value: node.id } });
  fireEvent.click(screen.getByRole("button", { name: /当前目录/ }));
  submit({ scope: "current", nodeId: node.id });
  fireEvent.click(screen.getByRole("button", { name: "全部文件" }));
  submit({ scope: "all", nodeId: node.id });
  fireEvent.click(screen.getByRole("button", { name: /当前目录/ }));
  fireEvent.change(nodes, { target: { value: "" } });
  expect(screen.queryByRole("button", { name: /当前目录/ })).toBeNull();
  submit({ scope: "all" });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

it.each([["LOCAL", "/api/storage/local"], ["SFTP", "/api/storage/sftp-download"]])(
  "links each %s snippet to its own line through the node's relay",
  async (driver, endpoint) => {
    const relativePath = "资料 & 车票/说明 #1.md";
    const hit = {
      nodeId: "n2", nodeDriver: driver, nodeName: "杭州", relativePath, filePath: "/private/" + relativePath,
      snippets: ["海风橘子", "第二次海风橘子"], lineNumbers: [2, 104],
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ results: [hit], totalMatches: 1, truncated: true })));
    renderWithI18n(<FilesSearchClient nodes={[]} />, { locale: "zh" });
    fireEvent.click(screen.getByRole("button", { name: "文件中的文本" }));
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "海风橘子" } });
    fireEvent.submit(search.closest("form")!);
    for (const line of hit.lineNumbers) {
      const link = await screen.findByRole("link", { name: new RegExp("第 " + line + " 行.*海风橘子") });
      const preview = new URL(link.getAttribute("href")!, "https://drive.test");
      expect(preview.pathname).toBe("/files/preview");
      expect(Object.fromEntries(preview.searchParams)).toMatchObject({
        name: "说明 #1.md", nodeId: "n2", relativePath, driver, line: String(line),
      });
      const relay = new URL(preview.searchParams.get("href")!, preview);
      expect(relay.pathname).toBe(endpoint);
      expect(Object.fromEntries(relay.searchParams)).toEqual({ nodeId: "n2", path: relativePath });
    }
  },
);

describe("UnifiedFileSearch request lifecycle", () => {
  it("clears a completed index notice when the search moves to another node or folder", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({ ok: true, partial: false, directories: 14, created: 230 });
    const search = (nodeId: string, searchPath: string) => (
      <UnifiedFileSearch nodeId={nodeId} searchPath={searchPath} searchInput="report"
        onSearchInputChange={vi.fn()} onFilenameSearch={vi.fn()} />
    );
    const { rerender } = renderWithI18n(search("a", "docs"), { locale: "en" });
    for (const [nodeId, path] of [["b", "docs"], ["b", "other"]] as const) {
      fireEvent.click(screen.getByRole("button", { name: "Index subfolders now" }));
      expect(await screen.findByText(/Index complete/)).toBeVisible();
      rerender(search(nodeId, path));
      expect(screen.queryByText(/Index complete/)).toBeNull();
    }
    post.mockRestore();
  });

  it("restores the recursive filename scope from navigation", () => {
    const onSearch = vi.fn();
    renderWithI18n(<UnifiedFileSearch nodeId="docs" searchInput="report" onSearchInputChange={vi.fn()} onFilenameSearch={onSearch} initialScope="all" />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(onSearch).toHaveBeenCalledWith("all");
  });

  it("cancels content search when switching modes and ignores a late success", async () => {
    const pending = deferred<Response>();
    const fetchMock = vi.fn().mockReturnValue(pending.promise);
    vi.stubGlobal("fetch", fetchMock);
    const onSearch = vi.fn();
    renderWithI18n(<UnifiedFileSearch nodeId="docs" initialScope="current" searchInput="report" onSearchInputChange={vi.fn()} onFilenameSearch={onSearch} />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Text inside files" }));
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(screen.getByRole("button", { name: "File names" }));
    expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true);
    expect(screen.getByRole("button", { name: "Search" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(onSearch).toHaveBeenCalledWith("current");
    await act(async () => pending.resolve(new Response(JSON.stringify({ results: [{ nodeId: "n1", relativePath: "stale.txt", snippets: ["stale content"] }], truncated: false, totalMatches: 1 }), { headers: { "Content-Type": "application/json" } })));
    fireEvent.click(screen.getByRole("button", { name: "Text inside files" }));
    expect(screen.queryByText("stale content")).not.toBeInTheDocument();
  });

  it("says why a content search was refused", async () => {
    // "Content search failed", whatever the server answered: too many searches, a query it does not take.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "RATE_LIMITED", error: "Too many requests", message: "Too many content searches; try again in a minute" }), { status: 429, headers: { "content-type": "application/json" } })));
    renderWithI18n(<UnifiedFileSearch searchInput="report" onSearchInputChange={vi.fn()} onFilenameSearch={vi.fn()} />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Text inside files" }));
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("Content search failed: Too many content searches; try again in a minute")).toBeInTheDocument();
  });

  it("aborts a pending request on unmount", () => {
    const fetchMock = vi.fn().mockReturnValue(new Promise(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = renderWithI18n(<UnifiedFileSearch searchInput="report" onSearchInputChange={vi.fn()} onFilenameSearch={vi.fn()} />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Text inside files" }));
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    unmount();
    expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  it("aborts the previous content search and keeps the newest result", async () => {
    const first = deferred<Response>();
    const fetchMock = vi.fn()
      .mockImplementationOnce((_url: string, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () => first.resolve(new Response(null, { status: 499 })));
        return first.promise;
      })
      .mockResolvedValueOnce(new Response(JSON.stringify({
        results: [{ filePath: "new.txt", relativePath: "new.txt", nodeId: "n1", nodeName: "Node", nodeDriver: "LOCAL", snippets: ["new hit"] }],
        totalMatches: 1,
        truncated: false,
      }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    function Harness() {
      const [query, setQuery] = useState("old");
      return <UnifiedFileSearch searchInput={query} onSearchInputChange={setQuery} onFilenameSearch={vi.fn()} />;
    }

    renderWithI18n(<Harness />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Text inside files" }));
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.change(screen.getByLabelText("Text inside files"), { target: { value: "new" } });
    fireEvent.submit(screen.getByLabelText("Text inside files").closest("form")!);

    expect(await screen.findByText("new hit")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstSignal = fetchMock.mock.calls[0]?.[1]?.signal as AbortSignal;
    expect(firstSignal.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByText("old")).not.toBeInTheDocument());
  });
});
