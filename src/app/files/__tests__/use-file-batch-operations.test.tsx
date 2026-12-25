import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
}));

vi.mock("@/lib/http/api-client", () => ({ api: { post: mocks.post } }));

import { useBatchCompress } from "../use-file-batch-operations";

function harness(overrides: Record<string, unknown> = {}) {
  const state = {
    compressing: false,
    selectedIds: new Set<string>(),
    scopeKey: "",
    toasts: [] as Array<{ type: string; message: string }>,
    refreshed: 0,
  };
  const input = {
    effectiveSelectedIds: ["f1", "f2"] as readonly string[],
    files: [
      { id: "f1", name: "a.txt", relativePath: "dir/a.txt", storageNodeId: "n1", storageNodeDriver: "LOCAL" },
      { id: "f2", name: "b.txt", relativePath: "dir/b.txt", storageNodeId: "n1", storageNodeDriver: "LOCAL" },
    ] as never,
    router: { refresh: () => { state.refreshed += 1; } } as never,
    clearSelection: () => { state.selectedIds = new Set(); state.compressing = false; },
    onRefresh: undefined,
    currentSelectionScopeKey: "scope-1",
    showToast: (type: "success" | "error" | "info", message: string) => { state.toasts.push({ type, message }); },
    t: (key: string) => key,
    setCompressing: (compressing: boolean) => { state.compressing = compressing; },
    setSelectedIds: (ids: Set<string>) => { state.selectedIds = ids; },
    setSelectedScopeKey: (k: string) => { state.scopeKey = k; },
    startTransition: (fn: () => void | Promise<void>) => { void fn(); },
    currentPath: "dir",
    ...overrides,
  };
  return { state, input };
}

describe("useBatchCompress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.post.mockReset();
    mocks.post.mockResolvedValue({ message: "done" });
  });

  it("posts the selected relative paths for a single-node selection", async () => {
    const { input } = harness();
    const { result } = renderHook(() => useBatchCompress(input as never));
    await act(async () => { result.current(); });
    const body = mocks.post.mock.calls[0]![1];
    expect(body.storageNodeId).toBe("n1");
    expect(body.relativePaths).toEqual(["dir/a.txt", "dir/b.txt"]);
    expect(body.targetDir).toBe("dir");
  });

  it("lets the server use the files' own folder in the all-locations view", async () => {
    // The all-locations path is virtual ("Node__id/dir"); sent as the
    // target, the server created it as a real folder on the node.
    const { input } = harness({ currentPath: undefined });
    const { result } = renderHook(() => useBatchCompress(input as never));
    await act(async () => { result.current(); });
    const body = mocks.post.mock.calls[0]![1];
    expect(body.targetDir).toBeUndefined();
    expect(body.relativePaths).toEqual(["dir/a.txt", "dir/b.txt"]);
  });

  it("refuses a selection spanning two storage nodes", async () => {
    // The API writes the archive into one mount; a cross-node request is a
    // guaranteed 400.
    const { state, input } = harness();
    (input.files as unknown as Array<{ storageNodeId: string }>)[1]!.storageNodeId = "n2";
    const { result } = renderHook(() => useBatchCompress(input as never));
    await act(async () => { result.current(); });
    expect(mocks.post).not.toHaveBeenCalled();
    expect(state.toasts.at(-1)).toMatchObject({ type: "error" });
  });

  it("refuses a non-LOCAL selection because server compress shells out to tar", async () => {
    const { state, input } = harness();
    (input.files as unknown as Array<{ storageNodeDriver: string }>)[1]!.storageNodeDriver = "SFTP";
    const { result } = renderHook(() => useBatchCompress(input as never));
    await act(async () => { result.current(); });
    expect(mocks.post).not.toHaveBeenCalled();
    expect(state.toasts.at(-1)).toMatchObject({ type: "error" });
  });

  it("surfaces a server-side failure and keeps the selection for retry", async () => {
    mocks.post.mockRejectedValue(new Error("disk full"));
    const { state, input } = harness();
    const { result } = renderHook(() => useBatchCompress(input as never));
    await act(async () => { result.current(); });
    expect(state.compressing).toBe(false);
    expect([...state.selectedIds]).toEqual(["f1", "f2"]);
    expect(state.toasts.at(-1)).toEqual({ type: "error", message: "disk full" });
  });

});
