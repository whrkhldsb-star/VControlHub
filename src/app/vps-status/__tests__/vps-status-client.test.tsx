import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { I18nProvider } from "@/lib/i18n/provider";
import { VpsStatusClient } from "../vps-status-client";
import { normalizeVpsStatusFilter } from "../use-vps-status-view";
import { expectTouchTarget } from "@/test/ui-assertions";

vi.mock("@/lib/http/api-client", () => ({
  api: { get: vi.fn() },
}));

vi.mock("@/app/vps-status/capacity-forecast-panel", () => ({
  CapacityForecastPanel: () => <div data-testid="capacity-forecast" />,
}));


const overview = {
  total: 2,
  online: 1,
  warning: 1,
  critical: 0,
  offline: 0,
  servers: [
    {
      serverId: "srv_1",
      serverName: "HK Prod",
      host: "203.0.113.10",
      enabled: true,
      status: "healthy" as const,
      cpu: 12.3,
      mem: 45.6,
      diskMax: 67.8,
      loadAvg1m: 0.4,
      networkInKbps: 1000,
      networkOutKbps: 500,
      uptime: "3 days",
      lastCheck: "2026-05-25T00:00:00.000Z",
    },
    {
      serverId: "srv_2",
      serverName: "US Edge",
      host: "203.0.113.20",
      enabled: true,
      status: "warning" as const,
      cpu: 88,
      mem: 70,
      diskMax: 60,
      loadAvg1m: 2.1,
      networkInKbps: 2000,
      networkOutKbps: 800,
      uptime: "1 hour",
      lastCheck: "2026-05-25T00:00:00.000Z",
    },
  ],
};

describe("normalizeVpsStatusFilter", () => {
  it("falls back to all for unknown URL values", () => {
    expect(normalizeVpsStatusFilter("online")).toBe("online");
    expect(normalizeVpsStatusFilter("issue")).toBe("issue");
    expect(normalizeVpsStatusFilter("unexpected")).toBe("all");
  });
});

function renderVps(locale: "zh" | "en" = "zh") {
  return render(
    <I18nProvider initialLocale={locale}>
      <VpsStatusClient serverCount={2} />
    </I18nProvider>,
  );
}

describe("VpsStatusClient (split fleet surface)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, "", "/vps-status");
    vi.useRealTimers();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/health?") || url.includes("history")) {
        return { history: [] };
      }
      return overview;
    });
  });

  it("explains the initial SSH sampling delay instead of showing a blank board", () => {
    vi.mocked(api.get).mockImplementation(() => new Promise(() => undefined));
    renderVps();
    expect(screen.getByRole("status")).toHaveTextContent("正在采集远程服务器指标");
    expect(screen.getByRole("status")).toHaveTextContent("SSH");
  });

  it("renders Komari/Nezha-style fleet cards and hits /api/health only", async () => {
    renderVps();
    expect((await screen.findAllByText("HK Prod")).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("US Edge")).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith("/api/health");
    });
    expect(api.get).not.toHaveBeenCalledWith("/api/system-health");
  });

  it("[F-21] calls a node whose host answers while SSH does not by the one word for it, not a warning", async () => {
    const unmanaged = { ...overview.servers[1]!, cpu: undefined, mem: undefined, status: "warning" as const, latencyMs: 27, errorKind: "ssh" as const,
      error: "SSH unreachable (host online, RTT 27ms): handshake failed", errorDetail: "SSH connection closed before handshake completed" };
    vi.mocked(api.get).mockImplementation(async (input) => String(input).includes("history") || String(input).includes("/api/health?")
      ? { history: [] } : { ...overview, servers: [overview.servers[0], unmanaged] });
    renderVps();
    expect((await screen.findAllByText("无法管理")).length).toBeGreaterThan(0);
    // Not "warning": the platform can do nothing there, and the badge says so.
    expect(screen.queryByText("警告")).not.toBeInTheDocument();
  });

  it("puts the server a link names first and draws its last day", async () => {
    window.history.replaceState({}, "", "/vps-status?server=srv_1");
    try {
      renderVps();
      const names = (await screen.findAllByRole("heading", { level: 3 })).map((heading) => heading.textContent);
      // Without a link the server with a warning comes first.
      expect(names.filter((name) => name === "HK Prod" || name === "US Edge")).toEqual(["HK Prod", "US Edge"]);
      expect(api.get).toHaveBeenCalledWith("/api/health?historyFor=srv_1&hours=24");
      expect(api.get).not.toHaveBeenCalledWith("/api/health?historyFor=srv_2&hours=24");
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });

  it("surfaces overview load failures instead of a blank board", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("健康检查接口不可用"));
    renderVps();
    expect(await screen.findByRole("alert")).toHaveTextContent("健康检查接口不可用");
  });

  it("counts only healthy nodes and puts the affected node and its trend before fleet averages", async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, "", "/vps-status");
    vi.mocked(api.get).mockResolvedValueOnce({
      ...overview, online: 2, warning: 0, critical: 1,
      servers: [overview.servers[0], { ...overview.servers[1], status: "critical" }],
    });
    renderVps();
    const trend = await screen.findByRole("button", { name: /趋势 · US Edge/ });
    expect(screen.getByText("在线正常").closest("article")).toHaveTextContent("在线正常1");
    expect(screen.getAllByRole("heading", { level: 3 })[0]).toHaveTextContent("US Edge");
    expect(trend.compareDocumentPosition(screen.getByText("跨服务器资源汇总")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(trend);
    expect(trend).toHaveAttribute("aria-expanded", "true");
  });

  it("draws the last day of a node, with a gap where it did not answer", async () => {
    const sample = (minute: number, cpu: number, online = true) => ({ t: `2026-10-01T00:${String(minute).padStart(2, "0")}:00.000Z`, cpu, mem: null, disk: null, online });
    vi.mocked(api.get).mockImplementation(async (input) => String(input).includes("historyFor")
      ? { history: [sample(0, 10), sample(5, 20), sample(10, 0, false), sample(15, 30), sample(20, 40)] } : overview);
    renderVps();
    await userEvent.setup().click(await screen.findByRole("button", { name: /趋势 · US Edge/ }));
    const chart = await screen.findByRole("img", { name: "趋势 · US Edge" });
    expect(chart.querySelectorAll("polyline")).toHaveLength(2);
  });

  it("filters to abnormal nodes", async () => {
    const user = userEvent.setup();
    renderVps();
    expect((await screen.findAllByText("HK Prod")).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "异常" }));
    expect(screen.getAllByText("US Edge").length).toBeGreaterThan(0);
    // Healthy card title should drop from the grid (summary may still mention averages only).
    expect(screen.queryAllByText("HK Prod").length).toBeLessThanOrEqual(1);
  });

  it("shows a history load error while keeping the node card expanded", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("history") || (url.includes("/api/health?") && url.includes("serverId"))) {
        throw new Error("历史指标读取失败");
      }
      return overview;
    });
    renderVps();
    expect((await screen.findAllByText("HK Prod")).length).toBeGreaterThan(0);
    const trendButtons = screen.getAllByRole("button", { name: /趋势|Trend/i });
    await user.click(trendButtons[0]!);
    await waitFor(() => {
      expect(screen.getAllByText(/历史指标读取失败/).length).toBeGreaterThan(0);
    });
  });

  it("honours the Settings refresh interval", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 60 }));
    renderVps();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getAllByText("HK Prod").length).toBeGreaterThan(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
    expect(api.get).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.get).toHaveBeenLastCalledWith("/api/health");
  });

  it("uses 44px touch targets on the refresh control", async () => {
    renderVps();
    expect((await screen.findAllByText("HK Prod")).length).toBeGreaterThan(0);
    const refresh = screen.getByRole("button", { name: "刷新健康状态" });
    expectTouchTarget(refresh);
  });

  it("switches to the compact table view and persists the preference", async () => {
    const user = userEvent.setup();
    renderVps();
    expect((await screen.findAllByText("HK Prod")).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "表格" }));
    expect(screen.getByRole("columnheader", { name: "服务器" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "CPU" })).toBeInTheDocument();
    const region = screen.getByRole("region", { name: "服务器状态" });
    expect(region).toHaveAttribute("tabindex", "0");
    const table = within(region).getByRole("table", { name: "服务器状态" });
    expect(within(table).getByRole("rowheader", { name: /HK Prod/ })).toHaveTextContent("203.0.113.10");
    expect(table.querySelector('[title="入站"] .sr-only')).toHaveTextContent("入站");
    expect(table.querySelector('[title="出站"] .sr-only')).toHaveTextContent("出站");
    expect(window.localStorage.getItem("vch.vpsStatus.viewMode")).toBe("table");
  });

  it("distinguishes a failed probe from a successful sample in both views", async () => {
    const user = userEvent.setup();
    const failed = { status: "offline", lastCheck: "2026-05-25T02:00:00Z" };
    vi.mocked(api.get).mockResolvedValueOnce({
      ...overview, servers: [
        { ...overview.servers[0], ...failed, lastSampleAt: "2026-05-25T01:00:00Z", failedSince: "2026-05-25T01:05:00Z", samplingIntervalSeconds: 300 },
        { ...overview.servers[1], ...failed, lastSampleAt: null },
      ],
    });
    renderVps();
    for (const table of [false, true]) {
      if (table) await user.click(screen.getByRole("button", { name: "表格" }));
      expect(await screen.findByText(/最近成功：.*09:00:00/)).toBeInTheDocument();
      expect(screen.getByText(/连续失败样本始于 .*09:05:00/)).toBeInTheDocument();
      expect(screen.getByText("从未上报")).toBeInTheDocument();
      expect(screen.getByText(/本次检测失败：.*10:00:00/)).toBeInTheDocument();
      expect(screen.getByTitle("Asia/Shanghai · 采样间隔 300 秒")).toHaveTextContent("最近成功：");
      expect(screen.getByText(/页面刷新：/)).toBeInTheDocument();
    }
  });

  it("shows a server somebody switched off as switched off, last and without figures", async () => {
    vi.mocked(api.get).mockImplementation(async (input) => {
      if (String(input).includes("history")) return { history: [] };
      return { ...overview, offline: 1, servers: [{ ...overview.servers[1], enabled: false, status: "offline" as const, cpu: undefined }, overview.servers[0]] };
    });
    renderVps();
    const card = (await screen.findByText("US Edge")).closest("article")!;
    expect(card).toHaveTextContent("已停用");
    expect(within(card).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(card.parentElement!.lastElementChild).toBe(card);
    // It is no failure: the number of offline servers leaves it out.
    expect(screen.getByText("离线").closest("article")).toHaveTextContent("0");
    // And the filter for problems leaves it out as well.
    await userEvent.setup().click(screen.getByRole("button", { name: "异常" }));
    expect(screen.queryByText("US Edge")).not.toBeInTheDocument();
  });

  it("says in the table too why a node could not be sampled", async () => {
    // The card shows the reason under the figures; the table said "离线" and nothing else.
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (input) => {
      if (String(input).includes("history")) return { history: [] };
      return { ...overview, offline: 1, servers: [overview.servers[0], { ...overview.servers[1], status: "offline" as const, cpu: undefined, error: "SSH 认证失败：密钥被拒绝" }] };
    });
    renderVps();
    expect((await screen.findAllByText("US Edge")).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "表格" }));
    const row = screen.getByRole("row", { name: /US Edge/ });
    expect(row).toHaveTextContent("SSH 认证失败：密钥被拒绝");
  });

  it("tells an empty fleet from a filter without matches", async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, "", "/vps-status");
    vi.mocked(api.get).mockImplementation(async (input) => {
      if (String(input).includes("history")) return { history: [] };
      return { total: 0, online: 0, warning: 0, critical: 0, offline: 0, servers: [] };
    });
    render(
      <I18nProvider initialLocale="zh">
        <VpsStatusClient serverCount={0} />
      </I18nProvider>,
    );
    // No filter is set and nothing is managed yet: not "no node under the current filter".
    expect(await screen.findByText("还没有纳管的服务器")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "前往服务器页面" })).toHaveAttribute("href", "/servers");
    expect(screen.queryByText("当前筛选下没有服务器")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "异常" }));
    expect(await screen.findByText("当前筛选下没有服务器")).toBeInTheDocument();
  });

  it("gates the platform diagnostics link to platform admins", async () => {
    const { unmount } = render(
      <I18nProvider initialLocale="zh">
        <VpsStatusClient serverCount={2} isPlatformAdmin={false} />
      </I18nProvider>,
    );
    expect((await screen.findAllByText("HK Prod")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "平台健康" })).not.toBeInTheDocument();
    unmount();

    render(
      <I18nProvider initialLocale="zh">
        <VpsStatusClient serverCount={2} isPlatformAdmin />
      </I18nProvider>,
    );
    expect((await screen.findAllByText("HK Prod")).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "平台健康" })).toHaveAttribute("href", "/health");
  });
});

describe("transfer rate units", () => {
  it("shows the measured KiB/s as bytes per second, not as bits", async () => {
    // networkInKbps is bytes / 1024 / second: 10 MiB/s used to read "10.2 Mbps" (it is about 84 Mbit/s).
    const { formatKibPerSecond } = await import("../vps-node-card");
    expect(formatKibPerSecond(10 * 1024)).toBe("10.0 MiB/s");
    expect(formatKibPerSecond(512)).toBe("512 KiB/s");
    expect(formatKibPerSecond(2 * 1024 * 1024)).toBe("2.0 GiB/s");
    expect(formatKibPerSecond(undefined)).toBe("—");
  });
});
