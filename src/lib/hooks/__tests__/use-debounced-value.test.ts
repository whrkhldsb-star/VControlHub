import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useDebouncedValue } from "../use-debounced-value";

afterEach(() => {
  vi.useRealTimers();
});

describe("useDebouncedValue", () => {
  it("starts settled and follows a value only once it stops changing", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ value }) => useDebouncedValue(value, 300), { initialProps: { value: "" } });
    expect(result.current).toBe("");

    rerender({ value: "n" });
    act(() => { vi.advanceTimersByTime(200); });
    rerender({ value: "ng" });
    act(() => { vi.advanceTimersByTime(299); });
    expect(result.current).toBe("");

    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current).toBe("ng");
  });
});
