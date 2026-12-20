import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useFileBrowserListing } from "../use-file-browser-listing";
import { api } from "@/lib/http/api-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

const baseInitial = {
  currentPath: "/foo",
  nodeIdFilter: "node_1",
  searchQuery: "",
  searchScope: "current",
  nodes: [],
  entries: [],
};

describe("useFileBrowserListing", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adopts refreshed rows without resetting an in-progress search or selection", () => {
    const initialData = { ...baseInitial, entries: ["before"] };
    const { result, rerender } = renderHook(props => useFileBrowserListing(props), { initialProps: { initialData } });
    act(() => result.current.setSearchInput("draft"));
    rerender({ initialData: { ...initialData, entries: ["after"] } });
    expect(result.current.data.entries).toEqual(["after"]);
    expect(result.current.searchInput).toBe("draft");
    expect(result.current.selectionEpoch).toBe(0);
  });

  it("preserves the current page on refresh and resets it for a different directory",async () => {
    const initialData = {...baseInitial,pagination:{page:12,pageSize:50},sort:"size" as const,direction:"desc" as const};
    vi.mocked(api.get).mockResolvedValue(initialData);
    const {result} = renderHook(() => useFileBrowserListing({initialData}));
    await act(async () => {await result.current.fetchFiles("/foo","","current","node_1");});
    expect(String(vi.mocked(api.get).mock.calls[0]![0])).toContain("page=12&pageSize=50&sort=size&direction=desc");
    await act(async () => {await result.current.fetchFiles("/other");});
    expect(new URL(String(vi.mocked(api.get).mock.calls[1]![0]),"https://example.test").searchParams.has("page")).toBe(false);
  });

  it("writes the clamped page returned by the server into browser history",async () => {
    const initialData = {...baseInitial,pagination:{page:12,pageSize:50}};
    vi.mocked(api.get).mockResolvedValue({...initialData,pagination:{page:3,pageSize:50}});
    const {result} = renderHook(() => useFileBrowserListing({initialData}));
    await act(async () => {await result.current.fetchFiles("/foo","","current","node_1",{page:12,resetSelection:true});});
    expect(new URLSearchParams(window.location.search).get("page")).toBe("3");
    expect(result.current.selectionEpoch).toBe(1);
  });

  it("restores the unfiltered root when Back reaches a URL without nodeId",async () => {
    vi.mocked(api.get).mockResolvedValue({...baseInitial,currentPath:"",nodeIdFilter:""});
    renderHook(() => useFileBrowserListing({initialData:baseInitial}));
    window.history.replaceState(null,"","/files");
    act(() => {window.dispatchEvent(new PopStateEvent("popstate"));});
    await waitFor(() => expect(vi.mocked(api.get)).toHaveBeenCalled());
    expect(new URL(String(vi.mocked(api.get).mock.calls[0]![0]),"https://example.test").searchParams.has("nodeId")).toBe(false);
  });

  it("exposes the initial data and a fresh selectionEpoch", () => {
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    expect(result.current.data).toBe(baseInitial);
    expect(result.current.loading).toBe(false);
    expect(result.current.listError).toBeNull();
    expect(result.current.selectionEpoch).toBe(0);
    expect(result.current.searchInput).toBe("");
  });

  it("fetchFiles sets loading, populates data, clears loading on success", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      ...baseInitial,
      currentPath: "/bar",
      entries: [{ id: "e1" }],
    });
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    let promise!: Promise<void>;
    act(() => {
      promise = result.current.fetchFiles("/bar");
    });
    expect(result.current.loading).toBe(true);
    await act(async () => {
      await promise;
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.data.currentPath).toBe("/bar");
  });

  it("fetchFiles builds the right query string (path, q, scope, nodeId)", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial });
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    await act(async () => {
      await result.current.fetchFiles("/dir", "report", "all", "node_2");
    });
    const [calledUrl, calledOpts] = vi.mocked(api.get).mock.calls[0]!;
    expect(calledUrl).toBe(
      "/api/files/list?path=%2Fdir&q=report&scope=all&nodeId=node_2",
    );
    expect(calledOpts).toMatchObject({ signal: expect.any(Object) });
  });

  it("fetchFiles omits the 'scope' param when it is 'current'", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial });
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    await act(async () => {
      await result.current.fetchFiles("/dir", undefined, "current", "node_1");
    });
    expect(vi.mocked(api.get).mock.calls[0]![0]).toBe(
      "/api/files/list?path=%2Fdir&nodeId=node_1",
    );
  });

  it("fetchFiles sets listError to the sync warning when the API returns one", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      ...baseInitial,
      syncWarning: "远端 SFTP 节点暂时无法访问",
    });
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    await act(async () => {
      await result.current.fetchFiles("/bar");
    });
    expect(result.current.listError).toBe("远端 SFTP 节点暂时无法访问");
  });

  it("fetchFiles surfaces a non-abort error and clears loading", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("网络异常"));
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    await act(async () => {
      await result.current.fetchFiles("/bar");
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.listError).toBe("网络异常");
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial, currentPath: "/bar" });
    await act(async () => { await result.current.retryListing(); });
    expect(vi.mocked(api.get).mock.calls.at(-1)?.[0]).toBe(vi.mocked(api.get).mock.calls.at(-2)?.[0]);
    expect(result.current.data.currentPath).toBe("/bar");
    expect(result.current.listError).toBeNull();
  });

  it("fetchFiles aborts the previous request when called twice quickly", async () => {
    let firstAbort: AbortSignal | undefined;
    let firstAborted = false;
    vi.mocked(api.get).mockImplementationOnce((_url, init) => {
      firstAbort = (init as { signal?: AbortSignal })?.signal;
      // Tie the abort to the first fetch so the test can observe it.
      if (firstAbort) {
        firstAbort.addEventListener("abort", () => {
          firstAborted = true;
        });
      }
      // Never resolve — the test will trigger the abort by calling
      // fetchFiles again.
      return new Promise(() => {}) as Promise<unknown>;
    });
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial });

    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    act(() => {
      void result.current.fetchFiles("/a");
    });
    expect(firstAborted).toBe(false);
    await act(async () => {
      await result.current.fetchFiles("/b");
    });
    expect(firstAborted).toBe(true);
  });

  it("fetchFiles bumps selectionEpoch when resetSelection is true", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial });
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    expect(result.current.selectionEpoch).toBe(0);
    await act(async () => {
      await result.current.fetchFiles("/bar", undefined, undefined, undefined, {
        resetSelection: true,
      });
    });
    expect(result.current.selectionEpoch).toBe(1);
  });

  it("aborts on unmount and cannot overwrite the destination page URL", async () => {
    let resolve!: (value: typeof baseInitial) => void;
    vi.mocked(api.get).mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const { result, unmount } = renderHook(() => useFileBrowserListing({ initialData: baseInitial }));
    let request!: Promise<void>;
    act(() => { request = result.current.fetchFiles("/slow-folder"); });
    const signal = vi.mocked(api.get).mock.calls[0]![1]!.signal;
    unmount();
    window.history.replaceState(null, "", "/settings");
    expect(signal?.aborted).toBe(true);
    await act(async () => { resolve(baseInitial); await request; });
    expect(window.location.pathname).toBe("/settings");
  });

  it("fetchFiles does not bump selectionEpoch when resetSelection is omitted", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial });
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    await act(async () => {
      await result.current.fetchFiles("/bar");
    });
    expect(result.current.selectionEpoch).toBe(0);
  });

  it("fetchFiles calls history.replaceState by default and pushState when asked", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial });
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    await act(async () => {
      await result.current.fetchFiles("/x");
    });
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy).not.toHaveBeenCalled();
    replaceSpy.mockClear();
    pushSpy.mockClear();
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial });
    await act(async () => {
      await result.current.fetchFiles("/y", undefined, undefined, undefined, {
        history: "push",
      });
    });
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("fetchFiles with history='none' leaves the URL alone", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial });
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    await act(async () => {
      await result.current.fetchFiles("/x", undefined, undefined, undefined, {
        history: "none",
      });
    });
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it("handleSearch reads searchInput and the latest data, then calls fetchFiles with resetSelection", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial, searchQuery: "q" });
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    act(() => {
      result.current.setSearchInput("q");
    });
    await act(async () => {
      result.current.handleSearch({
        preventDefault: () => {},
      } as unknown as React.FormEvent);
    });
    expect(vi.mocked(api.get).mock.calls[0]![0]).toBe(
      "/api/files/list?path=%2Ffoo&q=q&nodeId=node_1",
    );
  });

  it("handleScopeChange keeps the active search query but switches scope", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial, searchQuery: "alpha" });
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    // First fetch to put a real `searchQuery` into the data.
    await act(async () => {
      await result.current.fetchFiles("/foo", "alpha");
    });
    vi.mocked(api.get).mockReset();
    vi.mocked(api.get).mockResolvedValueOnce({ ...baseInitial, searchQuery: "alpha" });
    await act(async () => {
      result.current.handleScopeChange("all");
    });
    expect(vi.mocked(api.get).mock.calls[0]![0]).toBe(
      "/api/files/list?path=%2Ffoo&q=alpha&scope=all&nodeId=node_1",
    );
  });

  it("exposes mobileSidebarOpen only when manageMobileSidebar is true", () => {
    const off = renderHook(() =>
      useFileBrowserListing({ initialData: baseInitial }),
    );
    expect(off.result.current.mobileSidebarOpen).toBeUndefined();
    off.unmount();
    const on = renderHook(() =>
      useFileBrowserListing({
        initialData: baseInitial,
        manageMobileSidebar: true,
      }),
    );
    expect(on.result.current.mobileSidebarOpen).toBe(false);
    act(() => {
      on.result.current.setMobileSidebarOpen!(true);
    });
    expect(on.result.current.mobileSidebarOpen).toBe(true);
  });

  it("reacts to popstate by re-fetching from the URL with resetSelection + history:none", async () => {
    vi.mocked(api.get).mockResolvedValue({ ...baseInitial, currentPath: "/pop" });
    // Seed an initial state with a different search query than the URL.
    const initialData = { ...baseInitial, searchQuery: "stale" };
    const { result } = renderHook(() =>
      useFileBrowserListing({ initialData }),
    );
    // Replace the current URL so the hook can read a fresh state.
    window.history.replaceState(
      null,
      "",
      "/files?path=%2Fpop&q=fresh&scope=all&nodeId=node_2",
    );
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() =>
      expect(vi.mocked(api.get)).toHaveBeenCalledWith(
        "/api/files/list?path=%2Fpop&q=fresh&scope=all&nodeId=node_2&pageSize=100&sort=name&direction=asc&sync=0",
        expect.objectContaining({ signal: expect.any(Object) }),
      ),
    );
    expect(result.current.searchInput).toBe("fresh");
  });
});
