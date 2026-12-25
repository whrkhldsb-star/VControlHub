/**
 * useFleetHealth — the fleet overview of /vps-status: its first read, a failed refresh beside the last overview,
 * the refresh interval of the preference, and the per-server day history.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useFleetHealth } from "../use-fleet-health";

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

describe("useFleetHealth", () => {
  beforeEach(() => {
    getMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the fleet overview on mount, and nothing of the platform's self-check", async () => {
    getMock.mockResolvedValueOnce(sampleOverview);
    const { result } = renderHook(() => useFleetHealth("zh"));
    await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
    expect(getMock).toHaveBeenCalledWith("/api/health");
    expect(getMock).not.toHaveBeenCalledWith("/api/system-health");
    expect(result.current.isRefreshing).toBe(false);
    expect(result.current.lastRefresh).not.toBe("");
  });

  it("captures load errors without dropping the previous overview", async () => {
    getMock.mockResolvedValueOnce(sampleOverview).mockRejectedValueOnce(new Error("network down"));
    const { result } = renderHook(() => useFleetHealth("en"));
    await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
    await act(async () => {
      await result.current.fetchHealth();
    });
    expect(result.current.overview).toEqual(sampleOverview);
    expect(result.current.loadError).toBe("network down");
  });

  it("falls back to the translated error when a read fails without a message", async () => {
    getMock.mockResolvedValueOnce(sampleOverview).mockRejectedValueOnce("string-error");
    const { result } = renderHook(() => useFleetHealth("zh"));
    await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
    await act(async () => {
      await result.current.fetchHealth();
    });
    expect(result.current.loadError).toBe("加载健康状态失败");
  });

  it("merges fetchHistory into the per-server history map and clears the prior error", async () => {
    getMock
      .mockResolvedValueOnce(sampleOverview)
      .mockResolvedValueOnce({ history: [{ cpu: 10, mem: 20, disk: 30, online: true, t: "t" }] });
    const { result } = renderHook(() => useFleetHealth("en"));
    await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
    await act(async () => {
      await result.current.fetchHistory("srv_1");
    });
    expect(result.current.history.srv_1).toHaveLength(1);
    expect(result.current.historyErrors.srv_1).toBeUndefined();
  });

  it("captures per-server history errors with the reason", async () => {
    getMock.mockResolvedValueOnce(sampleOverview).mockRejectedValueOnce(new Error("boom"));
    const { result } = renderHook(() => useFleetHealth("en"));
    await waitFor(() => expect(result.current.overview).toEqual(sampleOverview));
    await act(async () => {
      await result.current.fetchHistory("srv_2");
    });
    expect(result.current.historyErrors.srv_2).toBe("boom");
  });

  it("asks again at the interval of the refresh preference", async () => {
    vi.useFakeTimers();
    getMock.mockResolvedValue(sampleOverview);
    renderHook(() => useFleetHealth("en"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(getMock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(getMock).toHaveBeenCalledTimes(3);
  });
});
