/**
 * useResourcePolling — unified loading/error/data + visibility-aware
 * polling hook. Tests cover: initial load, error capture, manual refresh,
 * loading-vs-refreshing distinction, interval polling, overlap de-dupe,
 * disabled/zero-interval, optimistic setData, and visibility pause/resume.
 *
 * Timers are faked for deterministic interval assertions.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useResourcePolling } from "../use-resource-polling";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("useResourcePolling — initial load", () => {
	it("starts in loading state and resolves to data", async () => {
		const fetcher = vi.fn().mockResolvedValue({ value: 42 });
		const { result } = renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 0 }));

		expect(result.current.loading).toBe(true);
		expect(result.current.data).toBeNull();

		await waitFor(() => expect(result.current.loading).toBe(false));
		expect(result.current.data).toEqual({ value: 42 });
		expect(result.current.error).toBeNull();
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("captures error message from a thrown Error", async () => {
		const fetcher = vi.fn().mockRejectedValue(new Error("boom"));
		const { result } = renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 0 }));

		await waitFor(() => expect(result.current.loading).toBe(false));
		expect(result.current.error).toBe("boom");
		expect(result.current.data).toBeNull();
	});

	it("uses a custom getErrorMessage when provided", async () => {
		const fetcher = vi.fn().mockRejectedValue("raw");
		const { result } = renderHook(() =>
			useResourcePolling({ fetcher, intervalSeconds: 0, getErrorMessage: () => "mapped" }),
		);

		await waitFor(() => expect(result.current.error).toBe("mapped"));
	});
});

describe("useResourcePolling — refresh", () => {
	it("manual refresh re-fetches and toggles refreshing (not loading) once data exists", async () => {
		const fetcher = vi.fn().mockResolvedValueOnce({ n: 1 }).mockResolvedValueOnce({ n: 2 });
		const { result } = renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 0 }));

		await waitFor(() => expect(result.current.data).toEqual({ n: 1 }));

		await act(async () => {
			await result.current.refresh();
		});

		expect(result.current.data).toEqual({ n: 2 });
		expect(result.current.loading).toBe(false);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("clears a prior error on a successful refresh", async () => {
		const fetcher = vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce({ ok: true });
		const { result } = renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 0 }));

		await waitFor(() => expect(result.current.error).toBe("x"));

		await act(async () => {
			await result.current.refresh();
		});
		expect(result.current.error).toBeNull();
		expect(result.current.data).toEqual({ ok: true });
	});

	it("de-dupes overlapping fetches but queues one follow-up", async () => {
		let resolveFirst: ((v: unknown) => void) | null = null;
		let resolveSecond: ((v: unknown) => void) | null = null;
		const fetcher = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise((r) => {
						resolveFirst = r;
					}),
			)
			.mockImplementationOnce(
				() =>
					new Promise((r) => {
						resolveSecond = r;
					}),
			);
		const { result } = renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 0 }));

		// first fetch is in flight (from mount); a manual refresh should queue, not drop
		await act(async () => {
			void result.current.refresh();
		});
		expect(fetcher).toHaveBeenCalledTimes(1);

		await act(async () => {
			resolveFirst?.({ done: "first" });
		});
		await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));

		await act(async () => {
			resolveSecond?.({ done: "second" });
		});
		await waitFor(() => expect(result.current.data).toEqual({ done: "second" }));
	});

	it("starts a new generation without waiting for a superseded fetcher to honor abort", async () => {
		let resolveFirst: ((v: unknown) => void) | null = null;
		const first = vi.fn(
			(_signal: AbortSignal) =>
				new Promise((r) => {
					resolveFirst = r;
				}),
		);
		const second = vi.fn().mockResolvedValue({ page: 2 });

		const { result, rerender } = renderHook(
			({ fetcher }) => useResourcePolling({ fetcher, intervalSeconds: 0 }),
			{ initialProps: { fetcher: first } },
		);

		expect(first).toHaveBeenCalledTimes(1);

		const signal = first.mock.calls[0]![0];
		rerender({ fetcher: second });
		expect(signal.aborted).toBe(true);
		expect(second).toHaveBeenCalledOnce();
		await waitFor(() => expect(result.current.data).toEqual({ page: 2 }));

		await act(async () => {
			resolveFirst?.({ page: 1 });
		});
		expect(result.current.data).toEqual({ page: 2 });
	});
});

describe("useResourcePolling stale responses", () => {
	it.each([false, true])("ignores a superseded request (failure=%s) while the new filter loads", async (failure) => {
		let resolveFirst!: (value: string) => void;
		let rejectFirst!: (error: Error) => void;
		let resolveSecond!: (value: string) => void;
		const first = () => new Promise<string>((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
		const second = () => new Promise<string>((resolve) => { resolveSecond = resolve; });
		const { result, rerender } = renderHook(
			({ fetcher }) => useResourcePolling({ fetcher, intervalSeconds: 0 }),
			{ initialProps: { fetcher: first } },
		);
		rerender({ fetcher: second });
		await act(async () => {
			if (failure) rejectFirst(new Error("old filter failed"));
			else resolveFirst("old filter");
		});
		expect(result.current.data).toBeNull();
		expect(result.current.error).toBeNull();
		expect(result.current.loading).toBe(true);
		await act(async () => { resolveSecond("new filter"); });
		expect(result.current.data).toBe("new filter");
		expect(result.current.loading).toBe(false);
	});
});

describe("useResourcePolling — interval polling", () => {
	async function advance(ms: number) {
		await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
	}

	it("polls on the interval when enabled", async () => {
		vi.useFakeTimers();
		const fetcher = vi.fn().mockResolvedValue({ tick: true });
		renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 5, pauseWhenHidden: false }));

		// initial fetch
		await advance(0);
		expect(fetcher).toHaveBeenCalledTimes(1);

		await advance(5000);
		expect(fetcher).toHaveBeenCalledTimes(2);

		await advance(5000);
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it("does not poll when intervalSeconds is 0", async () => {
		vi.useFakeTimers();
		const fetcher = vi.fn().mockResolvedValue({});
		renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 0 }));

		await advance(0);
		await advance(60_000);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("stays idle while disabled and allows a manual refresh", async () => {
		vi.useFakeTimers();
		const fetcher = vi.fn().mockResolvedValue({});
		const { result } = renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 5, enabled: false }));

		expect(result.current.loading).toBe(false);
		expect(fetcher).not.toHaveBeenCalled();
		await act(async () => { await result.current.refresh(); });
		expect(result.current.data).toEqual({});
		await advance(20_000);
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it("can restore once while idle, start immediately, and stop without an extra read", async () => {
		vi.useFakeTimers();
		const fetcher = vi.fn().mockResolvedValue({});
		const { rerender } = renderHook(
			(enabled) => useResourcePolling({ fetcher, intervalSeconds: 5, enabled, initialFetchWhenDisabled: true }),
			{ initialProps: false },
		);
		await advance(20_000);
		expect(fetcher).toHaveBeenCalledOnce();
		rerender(true);
		await advance(5_000);
		expect(fetcher).toHaveBeenCalledTimes(3);
		rerender(false);
		await advance(20_000);
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it("aborts and discards queued work and late callbacks on disable or unmount", async () => {
		const requests: Array<{ signal: AbortSignal; resolve: (value: string) => void }> = [];
		const fetcher = (signal: AbortSignal) => new Promise<string>((resolve) => requests.push({ signal, resolve }));
		const onSuccess = vi.fn();
		const onError = vi.fn();
		const { result, rerender, unmount } = renderHook(
			(enabled) => useResourcePolling({ fetcher, intervalSeconds: 5, enabled, onSuccess, onError }),
			{ initialProps: true },
		);
		await act(async () => { await result.current.refresh(); });
		rerender(false);
		expect(requests[0]!.signal.aborted).toBe(true);
		expect(result.current.loading).toBe(false);
		await act(async () => { requests[0]!.resolve("obsolete"); });
		expect(requests).toHaveLength(1);
		expect(result.current.data).toBeNull();
		rerender(true);
		unmount();
		expect(requests[1]!.signal.aborted).toBe(true);
		await act(async () => { requests[1]!.resolve("unmounted"); });
		expect(onSuccess).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
	});

	it("caps exponential backoff and restores the normal interval after success", async () => {
		vi.useFakeTimers();
		const fetcher = vi.fn().mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("still offline")).mockResolvedValue("ok");
		const { result } = renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 2, maxBackoffSeconds: 6 }));
		await advance(3999);
		expect(fetcher).toHaveBeenCalledOnce();
		await advance(1);
		expect(fetcher).toHaveBeenCalledTimes(2);
		await advance(5999);
		expect(fetcher).toHaveBeenCalledTimes(2);
		await advance(1);
		expect(result.current.error).toBeNull();
		expect(result.current.data).toBe("ok");
		await advance(2000);
		expect(fetcher).toHaveBeenCalledTimes(4);
	});

	it("pauses a scheduled refresh while hidden and catches up once on return", async () => {
		vi.useFakeTimers();
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		const fetcher = vi.fn().mockResolvedValue("ok");
		renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 2 }));
		await advance(0);
		visibility.mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		await advance(10_000);
		expect(fetcher).toHaveBeenCalledOnce();
		visibility.mockReturnValue("visible");
		await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
});

describe("useResourcePolling — setData", () => {
	it("replaces data locally without a fetch", async () => {
		const fetcher = vi.fn().mockResolvedValue({ n: 1 });
		const { result } = renderHook(() => useResourcePolling({ fetcher, intervalSeconds: 0 }));

		await waitFor(() => expect(result.current.data).toEqual({ n: 1 }));

		act(() => {
			result.current.setData({ n: 99 });
		});
		expect(result.current.data).toEqual({ n: 99 });
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("supports functional optimistic updates without stale snapshots", async () => {
		const fetcher = vi.fn().mockResolvedValue({ count: 1 });
		const { result } = renderHook(() => useResourcePolling<{ count: number }>({ fetcher, intervalSeconds: 0 }));
		await waitFor(() => expect(result.current.data).toEqual({ count: 1 }));

		act(() => {
			result.current.setData((current) => ({ count: (current?.count ?? 0) + 1 }));
			result.current.setData((current) => ({ count: (current?.count ?? 0) + 1 }));
		});
		expect(result.current.data).toEqual({ count: 3 });
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
