import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useApiResource, type ApiResourceOptions } from "../use-api-resource";

afterEach(() => {
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function renderResource<T>(initial: ApiResourceOptions<T>) {
  return renderHook((props: ApiResourceOptions<T>) => useApiResource(props), { initialProps: initial });
}

describe("useApiResource", () => {
  it("returns a refresh to its caller without handing it a different key's data", async () => {
    const pending = deferred<string>();
    const failure = new Error("offline");
    const fetcher = vi.fn().mockResolvedValueOnce("new").mockRejectedValueOnce(failure)
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce("other");
    const { result, rerender } = renderResource<string>({ key: "a", fetcher, initialData: "old" });
    let request!: Promise<string | undefined>;
    act(() => { request = result.current.reloadWithResult(); });
    await act(async () => { await expect(request).resolves.toBe("new"); });
    act(() => { request = result.current.reloadWithResult(); });
    await act(async () => { await expect(request).rejects.toBe(failure); });
    expect(result.current.data).toBe("new");
    act(() => { request = result.current.reloadWithResult(); });
    rerender({ key: "b", fetcher });
    await act(async () => { await expect(request).resolves.toBeUndefined(); });
    await act(async () => pending.resolve("late"));
    expect(result.current.data).toBe("other");
  });

  it("tells whoever waits for a key that is gone at once, however long the next key takes", async () => {
    const fetcher = vi.fn().mockReturnValue(new Promise<string>(() => {}));
    const { result, rerender } = renderResource<string>({ key: "a", fetcher, initialData: "old" });
    let request!: Promise<string | undefined>;
    act(() => { request = result.current.reloadWithResult(); });
    rerender({ key: "b", fetcher });
    await act(async () => { await expect(request).resolves.toBeUndefined(); });
    expect(result.current.loading).toBe(true);
  });

  it("settles a refresh requested by an action after the reader unmounted", async () => {
    const fetcher = vi.fn().mockResolvedValue("unused");
    const { result, unmount } = renderResource({ key: "a", fetcher, initialData: "old" });
    const reload = result.current.reloadWithResult;
    unmount();
    await expect(reload()).resolves.toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("loads the key and reports the answer", async () => {
    const fetcher = vi.fn().mockResolvedValue({ name: "a" });
    const { result } = renderResource({ key: "a", fetcher });

    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBeNull();
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual({ name: "a" });
    expect(result.current.error).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal);
  });

  it("never shows the previous key's data as the new key's", async () => {
    const second = deferred<string>();
    const fetcher = vi.fn().mockResolvedValueOnce("first item").mockReturnValueOnce(second.promise);
    const { result, rerender } = renderResource<string>({ key: "1", fetcher });
    await waitFor(() => expect(result.current.data).toBe("first item"));

    rerender({ key: "2", fetcher });
    expect(result.current.data).toBeNull();
    expect(result.current.loading).toBe(true);

    await act(async () => second.resolve("second item"));
    expect(result.current.data).toBe("second item");
    expect(result.current.loading).toBe(false);
  });

  it("reloads a cleared key when switching back before the next request finishes", async () => {
    const pending = deferred<string>();
    const fresh = deferred<string>();
    const fetcher = vi.fn()
      .mockResolvedValueOnce("first A")
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(fresh.promise);
    const { result, rerender } = renderResource<string>({ key: "A", fetcher });
    await waitFor(() => expect(result.current.data).toBe("first A"));

    act(() => result.current.setData(null));
    rerender({ key: "B", fetcher });
    expect(fetcher).toHaveBeenCalledTimes(2);
    rerender({ key: "A", fetcher });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(result.current).toMatchObject({ data: null, loading: true, error: null });

    await act(async () => fresh.resolve("fresh A"));
    await act(async () => pending.resolve("late B"));
    expect(result.current).toMatchObject({ data: "fresh A", loading: false, error: null });
  });

  it("keeps the previous answer on screen while the next key loads when asked to", async () => {
    const next = deferred<string>();
    const fetcher = vi.fn().mockResolvedValueOnce("page 1").mockReturnValueOnce(next.promise);
    const { result, rerender } = renderResource<string>({ key: "p1", fetcher, keepPreviousData: true });
    await waitFor(() => expect(result.current.data).toBe("page 1"));

    rerender({ key: "p2", fetcher, keepPreviousData: true });
    expect(result.current.data).toBe("page 1");
    expect(result.current.loading).toBe(true);

    await act(async () => next.resolve("page 2"));
    expect(result.current.data).toBe("page 2");
  });

  it("aborts a superseded request and ignores its late answer", async () => {
    const slow = deferred<string>();
    const fast = deferred<string>();
    const fetcher = vi.fn().mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    const { result, rerender } = renderResource<string>({ key: "old", fetcher });
    const firstSignal = fetcher.mock.calls[0]?.[0] as AbortSignal;

    rerender({ key: "new", fetcher });
    expect(firstSignal.aborted).toBe(true);
    await act(async () => fast.resolve("new answer"));
    await act(async () => slow.resolve("old answer"));

    expect(result.current.data).toBe("new answer");
    expect(result.current.loading).toBe(false);
  });

  it("stays idle without a key and aborts what was in flight", async () => {
    const pending = deferred<string>();
    const fetcher = vi.fn().mockReturnValueOnce(pending.promise);
    const { result, rerender } = renderResource<string>({ key: "open", fetcher });
    const signal = fetcher.mock.calls[0]?.[0] as AbortSignal;

    rerender({ key: null, fetcher });
    expect(signal.aborted).toBe(true);
    expect(result.current).toMatchObject({ data: null, loading: false, error: null });
    await act(async () => pending.resolve("late"));
    expect(result.current.data).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("asks again for a key that comes back after an idle stretch, showing its last answer meanwhile", async () => {
    const again = deferred<string>();
    const fetcher = vi.fn().mockResolvedValueOnce("first look").mockReturnValueOnce(again.promise);
    const { result, rerender } = renderResource<string>({ key: "item", fetcher });
    await waitFor(() => expect(result.current.data).toBe("first look"));

    rerender({ key: null, fetcher });
    rerender({ key: "item", fetcher });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ data: "first look", loading: true });

    await act(async () => again.resolve("second look"));
    expect(result.current).toMatchObject({ data: "second look", loading: false });
  });

  it("shows the server-rendered answer without asking, and asks once the key changes", async () => {
    const fetcher = vi.fn().mockResolvedValue("filtered");
    const { result, rerender } = renderResource<string>({ key: "all", fetcher, initialData: "rendered", keepPreviousData: true });

    expect(result.current).toMatchObject({ data: "rendered", loading: false });
    expect(fetcher).not.toHaveBeenCalled();

    rerender({ key: "open-only", fetcher, initialData: "rendered", keepPreviousData: true });
    await waitFor(() => expect(result.current.data).toBe("filtered"));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("words a failure, clears it while asking again, and keeps the data it had", async () => {
    const onError = vi.fn();
    const retry = deferred<string>();
    const fetcher = vi.fn()
      .mockResolvedValueOnce("loaded")
      .mockRejectedValueOnce(new Error("gateway down"))
      .mockReturnValueOnce(retry.promise);
    const { result } = renderResource<string>({ key: "k", fetcher, onError, errorFallback: "Could not load" });
    await waitFor(() => expect(result.current.data).toBe("loaded"));

    let failed!: Promise<void>;
    act(() => { failed = result.current.reload(); });
    await act(async () => { await failed; });
    expect(result.current.error).toBe("gateway down");
    expect(result.current.data).toBe("loaded");
    expect(onError).toHaveBeenCalledWith(expect.any(Error));

    let again!: Promise<void>;
    act(() => { again = result.current.reload(); });
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(true);
    await act(async () => {
      retry.resolve("reloaded");
      await again;
    });
    expect(result.current.data).toBe("reloaded");
  });

  it("reports a fetcher that throws before it returns a promise like one that rejects", async () => {
    const fetcher = vi.fn((): Promise<string> => {
      throw new Error("bad request built");
    });
    const { result } = renderResource<string>({ key: "k", fetcher });
    await waitFor(() => expect(result.current.error).toBe("bad request built"));
    expect(result.current.loading).toBe(false);
  });

  it("falls back to the given sentence when a failure carries no message", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error(""));
    const { result } = renderResource<string>({ key: "k", fetcher, errorFallback: "Could not load" });
    await waitFor(() => expect(result.current.error).toBe("Could not load"));
  });

  it("resolves a reload only once its own answer has landed", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const fetcher = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderResource<string>({ key: "k", fetcher });
    const reloaded = vi.fn();

    act(() => { void result.current.reload().then(reloaded); });
    await act(async () => first.resolve("stale"));
    expect(reloaded).not.toHaveBeenCalled();
    await act(async () => second.resolve("fresh"));
    expect(reloaded).toHaveBeenCalledOnce();
    expect(result.current.data).toBe("fresh");
  });

  it("waits for a typed key to settle, but loads the first key and reloads at once", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn((signal: AbortSignal) => Promise.resolve(signal.aborted ? "aborted" : "ok"));
    const { result, rerender } = renderResource<string>({ key: "", fetcher, debounceMs: 300 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => {});

    rerender({ key: "n", fetcher, debounceMs: 300 });
    rerender({ key: "ng", fetcher, debounceMs: 300 });
    rerender({ key: "ngi", fetcher, debounceMs: 300 });
    expect(result.current.loading).toBe(true);
    await act(async () => { vi.advanceTimersByTime(299); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(false);

    act(() => { void result.current.reload(); });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("reads the fetcher of the latest render when it asks, without asking again for a new closure", async () => {
    const older = vi.fn().mockResolvedValue("older");
    const newer = vi.fn().mockResolvedValue("newer");
    const { result, rerender } = renderResource<string>({ key: "k", fetcher: older });
    await waitFor(() => expect(result.current.data).toBe("older"));

    rerender({ key: "k", fetcher: newer });
    expect(newer).not.toHaveBeenCalled();
    let reloaded!: Promise<void>;
    act(() => { reloaded = result.current.reload(); });
    await act(async () => { await reloaded; });
    expect(newer).toHaveBeenCalledOnce();
    expect(result.current.data).toBe("newer");
  });

  it("passes each answer to onSuccess and lets the caller replace the data", async () => {
    const onSuccess = vi.fn();
    const fetcher = vi.fn().mockResolvedValue([1, 2]);
    const { result } = renderResource<number[]>({ key: "k", fetcher, onSuccess });
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith([1, 2]));

    act(() => result.current.setData((current) => [...(current ?? []), 3]));
    expect(result.current.data).toEqual([1, 2, 3]);
    act(() => result.current.setData(null));
    expect(result.current.data).toBeNull();
  });

  it("aborts on unmount and does not leave a reload waiting", async () => {
    const fetcher = vi.fn((_signal: AbortSignal) => new Promise<string>(() => {}));
    const { result, unmount } = renderResource<string>({ key: "k", fetcher });
    const signal = fetcher.mock.calls[0]?.[0] as AbortSignal;
    let reload!: Promise<void>;
    act(() => { reload = result.current.reload(); });

    unmount();
    expect(signal.aborted).toBe(true);
    await expect(reload).resolves.toBeUndefined();
  });
});
