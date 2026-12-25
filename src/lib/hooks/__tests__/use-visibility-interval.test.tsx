import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useVisibilityInterval, useVisibleResourceKey } from "../use-visibility-interval";

describe("useVisibilityInterval", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("waits once per key without restarting an active read on tab changes", () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const { result, rerender } = renderHook((key: string) => useVisibleResourceKey(key), { initialProps: "a" });
    expect(result.current).toBeNull();
    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(result.current).toBe("a");
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(result.current).toBe("a");
    rerender("b");
    expect(result.current).toBeNull();
  });

  it("pauses in hidden tabs and catches up when visible again", () => {
    const callback = vi.fn();
    let visibilityState: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilityState);

    renderHook(() => useVisibilityInterval(callback, 1000));
    act(() => vi.advanceTimersByTime(1000));
    expect(callback).toHaveBeenCalledTimes(1);

    visibilityState = "hidden";
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    act(() => vi.advanceTimersByTime(3000));
    expect(callback).toHaveBeenCalledTimes(1);

    visibilityState = "visible";
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(callback).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(1000));
    expect(callback).toHaveBeenCalledTimes(3);
  });
});
