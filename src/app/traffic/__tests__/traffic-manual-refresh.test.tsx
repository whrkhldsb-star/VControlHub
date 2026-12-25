import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

/**
 * With manual refresh, the page's Refresh button re-read the local summary
 * only: the servers' samples and the 24 h / 7 d curve stayed as loaded.
 */
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: mocks.fetch } }));
vi.mock("@/lib/preferences/use-refresh-interval", () => ({ useRefreshInterval: () => 0 }));

import TrafficPage from "../traffic-page-client";

const calls = (prefix: string) => mocks.fetch.mock.calls.filter(([url]) => String(url).startsWith(prefix)).length;

describe("traffic page refresh", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/traffic");
    vi.useFakeTimers();
    mocks.fetch.mockReset();
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/traffic/servers")) return { servers: [], truncated: false };
      if (url.startsWith("/api/traffic/history")) return { history: [] };
      const primary = { iface: "eth0", rxBytes: 1, txBytes: 1, rxLabel: "1 B", txLabel: "1 B", rxRateBytesPerSecond: 1, txRateBytesPerSecond: 1, rxRateLabel: "1 B/s", txRateLabel: "1 B/s", intervalSeconds: 5 };
      return { timestamp: new Date().toISOString(), currentServer: { primaryInterface: primary, interfaces: [primary] } };
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("re-reads the servers' samples and the shown history too", async () => {
    renderWithI18n(<TrafficPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByRole("button", { name: "24h" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const before = { servers: calls("/api/traffic/servers"), history: calls("/api/traffic/history") };

    fireEvent.click(screen.getAllByRole("button", { name: /^(刷新|Refresh)$/ })[0]!);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(calls("/api/traffic/servers")).toBe(before.servers + 1);
    expect(calls("/api/traffic/history")).toBe(before.history + 1);
  });

  it("says why the figures could not be read, and does not report servers it could not ask as absent", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/traffic/servers")) throw new Error("数据库繁忙");
      throw new Error("缺少权限: server:read");
    });
    renderWithI18n(<TrafficPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // The reason, which used to be replaced by "无法获取流量数据" whatever it was.
    expect(screen.getByText("缺少权限: server:read")).toBeInTheDocument();
    // A read that failed left the list empty, and the card said there were no enabled servers.
    expect(screen.getByText("数据库繁忙")).toBeInTheDocument();
    expect(screen.queryByText(/暂无已启用的服务器/)).not.toBeInTheDocument();
  });
});
