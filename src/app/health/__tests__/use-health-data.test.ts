/**
 * useHealthData — pure-logic hook tests.
 * Verifies the fetch sequencing, error state, history merge, and the
 * auto-refresh interval contract. Network calls are mocked via
 * `get`; timers use vi.useFakeTimers so the interval test stays
 * deterministic.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useHealthData } from "../use-health-data";

const getMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/http/api-client", () => ({ api: { get: getMock } }));

vi.mock("@/lib/preferences/refresh-interval", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/preferences/refresh-interval")>()),
	getRefreshIntervalFromStorage: () => 5,
}));

const sampleOverview = {
	total: 2,
	online: 2,
	warning: 0,
	critical: 0,
	offline: 0,
	servers: [
		{
			serverId: "srv_1",
			serverName: "node-1",
			host: "10.0.0.1",
			enabled: true,
			status: "healthy",
			lastCheck: "2026-06-14T00:00:00Z",
		},
	],
};

const sampleSystemHealth = {
	generatedAt: "2026-06-14T00:00:00Z",
	summary: { total: 1, healthy: 1, warning: 0, critical: 0, overall: "healthy" as const },
	checks: [],
};

describe("useHealthData", () => {
	beforeEach(() => {
		getMock.mockReset();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("fires the initial overview + system-health fetch on mount", async () => {
		getMock
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce(sampleSystemHealth);
		const { result } = renderHook(() =>
			useHealthData({ locale: "zh" }),
		);
		await waitFor(() => {
			expect(getMock).toHaveBeenCalledWith("/api/health");
			expect(getMock).toHaveBeenCalledWith("/api/system-health");
		});
		await waitFor(() => {
			expect(result.current.overview).toEqual(sampleOverview);
			expect(result.current.systemHealth).toEqual(sampleSystemHealth);
		});
		expect(result.current.isRefreshing).toBe(false);
	});

	it("captures load errors without dropping the previous overview", async () => {
		getMock
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce(sampleSystemHealth)
			.mockRejectedValueOnce(new Error("network down"));
		const { result } = renderHook(() =>
			useHealthData({ locale: "en" }),
		);
		await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
		await act(async () => {
			await result.current.fetchHealth();
		});
		expect(result.current.overview).toEqual(sampleOverview); // unchanged
		expect(result.current.loadError).toBe("network down");
	});

	it("falls back to translated error when fetch throws a non-Error", async () => {
		getMock
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce(sampleSystemHealth)
			.mockRejectedValueOnce("string-error");
		const { result } = renderHook(() =>
			useHealthData({ locale: "zh" }),
		);
		await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
		await act(async () => {
			await result.current.fetchHealth();
		});
		expect(result.current.loadError).toBe("加载健康状态失败");
	});

	it("merges fetchHistory into the per-server history map and clears the prior error", async () => {
		getMock
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce(sampleSystemHealth)
			.mockResolvedValueOnce({ history: [{ cpu: 10, mem: 20, disk: 30, online: true, t: "t" }] });
		const { result } = renderHook(() =>
			useHealthData({ locale: "en" }),
		);
		await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
		await act(async () => {
			await result.current.fetchHistory("srv_1");
		});
		expect(result.current.history.srv_1).toHaveLength(1);
		expect(result.current.historyErrors.srv_1).toBeUndefined();
	});

	it("captures per-server history errors with the translated message", async () => {
		getMock
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce(sampleSystemHealth)
			.mockRejectedValueOnce(new Error("boom"));
		const { result } = renderHook(() =>
			useHealthData({ locale: "en" }),
		);
		await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
		await act(async () => {
			await result.current.fetchHistory("srv_2");
		});
		expect(result.current.historyErrors.srv_2).toBe("boom");
	});

	it("runs the auto-refresh interval and re-fetches on each tick", async () => {
		vi.useFakeTimers();
		getMock
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce(sampleSystemHealth)
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce(sampleSystemHealth)
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce(sampleSystemHealth);
		renderHook(() =>
			useHealthData({ locale: "en" }),
		);
		// Initial fetch (deferred via setTimeout 0).
		await vi.advanceTimersByTimeAsync(0);
		expect(getMock).toHaveBeenCalledTimes(2);
		// First auto-refresh tick at 5s (mocked interval).
		await vi.advanceTimersByTimeAsync(5000);
		expect(getMock).toHaveBeenCalledTimes(4);
		// Second auto-refresh tick.
		await vi.advanceTimersByTimeAsync(5000);
		expect(getMock).toHaveBeenCalledTimes(6);
	});

	it("ignores non-system-health payloads in fetchSystemHealth", async () => {
		getMock
			.mockResolvedValueOnce(sampleOverview)
			.mockResolvedValueOnce({ generatedAt: 123, summary: null, checks: "nope" });
		const { result } = renderHook(() =>
			useHealthData({ locale: "en" }),
		);
		await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
		await act(async () => {
			await result.current.fetchSystemHealth();
		});
		// System-health stays null because the payload failed the type guard.
		expect(result.current.systemHealth).toBeNull();
	});

	it("uses the initial system-health report when provided", () => {
		getMock.mockReset();
		const { result } = renderHook(() =>
			useHealthData({
				locale: "en",
				initialSystemHealth: sampleSystemHealth,
			}),
		);
		expect(result.current.systemHealth).toEqual(sampleSystemHealth);
	});

	it("mode=system only hits /api/system-health", async () => {
		getMock.mockResolvedValueOnce(sampleSystemHealth);
		renderHook(() =>
			useHealthData({ locale: "zh", mode: "system" }),
		);
		await waitFor(() => {
			expect(getMock).toHaveBeenCalledWith("/api/system-health");
		});
		expect(getMock).not.toHaveBeenCalledWith("/api/health");
	});

	it("mode=vps only hits /api/health", async () => {
		getMock.mockResolvedValueOnce(sampleOverview);
		renderHook(() =>
			useHealthData({ locale: "zh", mode: "vps" }),
		);
		await waitFor(() => {
			expect(getMock).toHaveBeenCalledWith("/api/health");
		});
		expect(getMock).not.toHaveBeenCalledWith("/api/system-health");
	});

});
