import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { I18nProvider } from "@/lib/i18n/provider";
import { DashboardAnalyticsPanel, formatShortDate, everyDay } from "../dashboard-analytics-panel";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

const getMock = vi.mocked(api.get);

function renderPanel(locale: "zh" | "en" = "zh") {
  return render(
    <I18nProvider initialLocale={locale}>
      <DashboardAnalyticsPanel />
    </I18nProvider>,
  );
}

describe("DashboardAnalyticsPanel", () => {
  beforeEach(() => {
    getMock.mockReset();
  });

  it("loads the dashboard analytics API and renders operational trends", async () => {
    getMock.mockResolvedValue({
      asOf: "2026-01-01T08:00:00Z", timeZone: "Asia/Shanghai",
      servers: [{ time: "2026-01-01T00:00:00.000Z", cpu: 12, memory: 34, disk: 56 }],
      downloads: [{ date: "2026-01-01", completed: 2, failed: 1, running: 1, pending: 0 }],
      audit: [{ date: "2026-01-01", total: 3 }],
      imageBed: [{ date: "2025-12-25", count: 12, size: 7000 }, { date: "2026-01-01", count: 4, size: 4096 }],
    });

    renderPanel();

    expect(screen.getByText("正在加载趋势…")).toBeInTheDocument();

    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/dashboard/analytics?type=all", { signal: expect.any(AbortSignal) }));
    expect(await screen.findByText("数据趋势")).toBeInTheDocument();
    expect(screen.getByText("服务器资源 · 近 24 小时")).toBeInTheDocument();
    expect(screen.getByTestId("server-analytics-chart")).toHaveTextContent("CPU");
    expect(screen.getByTestId("server-analytics-chart")).toHaveTextContent("56%");
    expect(screen.getByTestId("download-analytics-chart")).toHaveTextContent("完成");
    expect(screen.getByTestId("download-analytics-chart")).toHaveTextContent("失败");
    expect(screen.getByText("共 4 张，4.0 KB")).toBeInTheDocument();
    expect(screen.getByText("共 3 条，最多的一天 3 条")).toBeInTheDocument();
  });

  it("shows an actionable inline error when the analytics API fails", async () => {
    getMock.mockRejectedValue(new Error("analytics unavailable"));

    renderPanel();

    expect(await screen.findByText(/趋势数据暂不可用/)).toHaveTextContent("趋势数据暂不可用：analytics unavailable");
  });

  it("uses the active locale for dashboard analytics labels", async () => {
    getMock.mockResolvedValue({
      servers: [],
      downloads: [],
      audit: [],
      imageBed: [],
    });

    renderPanel("en");

    expect(await screen.findByText("Data trends")).toBeInTheDocument();
    expect(screen.getByText("Server resources, last 24 hours")).toBeInTheDocument();
    expect(screen.getByText("No server metric snapshots yet.")).toBeInTheDocument();
    expect(screen.getByText("Download tasks, last 7 days")).toBeInTheDocument();
    expect(screen.getByText("No download tasks in the last 7 days.")).toBeInTheDocument();
    expect(screen.queryByText("数据趋势")).not.toBeInTheDocument();
    expect(screen.queryByText("暂无服务器指标快照。")).not.toBeInTheDocument();
  });

  it("renders only permitted analytics domains and uses a single-column layout when one card is visible", async () => {
    getMock.mockResolvedValue({
      servers: [],
      downloads: [{ date: "2026-01-01", completed: 2, failed: 0, running: 0, pending: 0 }],
      audit: [],
      imageBed: [],
    });

    const { container } = render(
      <I18nProvider initialLocale="en">
        <DashboardAnalyticsPanel visible={{ servers: false, downloads: true, audit: false, imageBed: false }} />
      </I18nProvider>,
    );

    expect(await screen.findByText("Download tasks, last 7 days")).toBeInTheDocument();
    expect(screen.queryByText("Server resources, last 24 hours")).not.toBeInTheDocument();
    expect(screen.queryByText("Audit activity, last 30 days")).not.toBeInTheDocument();
    expect(screen.queryByText("Image-bed uploads, last 7 days")).not.toBeInTheDocument();
    const grid = container.querySelector('[data-testid="download-analytics-chart"]')?.parentElement?.parentElement;
    expect(grid?.className).not.toContain("xl:grid-cols-2");
  });

  it("refreshes the permitted series after the account's role changes", async () => {
    getMock.mockResolvedValueOnce({ audit: [] }).mockResolvedValueOnce({ imageBed: [] });
    const panel = (audit: boolean) => (
      <I18nProvider initialLocale="en">
        <DashboardAnalyticsPanel visible={{ servers: false, downloads: false, audit, imageBed: !audit }} />
      </I18nProvider>
    );
    const { rerender } = render(panel(true));
    expect(await screen.findByText("Audit activity, last 30 days")).toBeVisible();
    rerender(panel(false));
    expect(screen.queryByText("Audit activity, last 30 days")).toBeNull();
    expect(await screen.findByText("Image-bed uploads, last 7 days")).toBeVisible();
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("skips loading and renders nothing when no analytics domain is permitted", () => {
    const { container } = render(
      <I18nProvider initialLocale="en">
        <DashboardAnalyticsPanel visible={{ servers: false, downloads: false, audit: false, imageBed: false }} />
      </I18nProvider>,
    );

    expect(container).toBeEmptyDOMElement();
    expect(getMock).not.toHaveBeenCalled();
  });
});

describe("formatShortDate", () => {
  it("labels a day key as that calendar day in any browser time zone", () => {
    // new Date("2026-10-19") is UTC midnight: a browser west of UTC showed 10/18.
    expect(formatShortDate("2026-10-19")).toBe("10/19");
    expect(formatShortDate("2026-01-05")).toBe("1/5");
  });
});

// The server leaves out a day without an entry: 12/17 stood right beside 12/19, as if nothing were missing between them.
it("draws a day on which nothing happened as an empty day", () => {
  const now = new Date("2026-12-20T04:00:00.000Z");
  expect(everyDay([{ date: "2026-12-17", total: 4 }, { date: "2026-12-19", total: 2 }], 5, { total: 0 }, now)).toEqual([
    { date: "2026-12-16", total: 0 }, { date: "2026-12-17", total: 4 }, { date: "2026-12-18", total: 0 }, { date: "2026-12-19", total: 2 }, { date: "2026-12-20", total: 0 },
  ]);
});
