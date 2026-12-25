import { act, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderHookWithI18n } from "@/lib/i18n/__tests__/test-helpers";

import { useNodeFolderListing } from "../use-node-folder-listing";

const listing = (name: string) => ({ folders: [{ name, path: name }], files: [], pagination: { page: 1, pageSize: 100, totalItems: 250, totalPages: 3 } });

describe("useNodeFolderListing", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks the node for the first page, reads later pages from the index, and asks the node again on refresh", async () => {
    const get = vi.spyOn(api, "get").mockImplementation(async (url) => listing(String(url)));
    const { result, rerender } = renderHookWithI18n(
      ({ page }: { page: number }) => useNodeFolderListing({ nodeId: "node", path: "photos", page, errorFallback: "failed" }),
      { initialProps: { page: 1 } },
    );
    await waitFor(() => expect(result.current.listing).not.toBeNull());
    rerender({ page: 2 });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    act(() => { void result.current.refresh(); });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      "/api/files/list?nodeId=node&page=1&path=photos",
      "/api/files/list?nodeId=node&page=2&path=photos&sync=0",
      "/api/files/list?nodeId=node&page=2&path=photos",
    ]);
  });

  it("keeps a folder on screen while the next one of the same node loads, but never shows another node's", async () => {
    let release!: (value: unknown) => void;
    vi.spyOn(api, "get")
      .mockResolvedValueOnce(listing("first"))
      .mockImplementation(() => new Promise((resolve) => { release = resolve; }) as never);
    const { result, rerender } = renderHookWithI18n(
      ({ nodeId, path }: { nodeId: string; path: string }) => useNodeFolderListing({ nodeId, path, page: 1, errorFallback: "failed" }),
      { initialProps: { nodeId: "a", path: "" } },
    );
    await waitFor(() => expect(result.current.listing?.folders[0]?.name).toBe("first"));
    rerender({ nodeId: "a", path: "first" });
    expect(result.current).toMatchObject({ loading: true, listing: { folders: [{ name: "first" }] } });
    rerender({ nodeId: "b", path: "" });
    expect(result.current).toMatchObject({ loading: true, listing: null });
    await act(async () => { release(listing("other")); });
    await waitFor(() => expect(result.current.listing?.folders[0]?.name).toBe("other"));
  });
});
