import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MonitoringPageClient from "../monitoring-page-client";
import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

vi.mock("@/components/page-shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/page-shell")>()),
  PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
  PageHeader: ({ eyebrow, title, description, children }: { eyebrow?: React.ReactNode; title?: React.ReactNode; description?: React.ReactNode; children?: React.ReactNode }) => (
    <div>
      {eyebrow ? <p>{eyebrow}</p> : null}
      <h1>{title}</h1>
      {description ? <p>{description}</p> : null}
      {children}
    </div>
  ),
  SurfacePanel: ({ title, children }: { title?: React.ReactNode; children: React.ReactNode }) => (
    <section>
      {title ? <h2>{title}</h2> : null}
      {children}
    </section>
  ),
  Toolbar: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

const stats = {
  hostname: "vps-1",
  platform: "linux",
  arch: "x64",
  uptime: "3 days",
  cpu: { model: "Intel Xeon Demo", cores: 4, usage: "12", loadAvg: ["0.1", "0.2", "0.3"] },
  memory: { total: "8 GB", used: "2 GB", free: "6 GB", usagePercent: "25" },
  disk: "20G / 100G",
  network: [{ iface: "eth0", rx: "1 MB", tx: "2 MB" }],
  topProcesses: [{ pid: "123", cpu: "1.0", mem: "2.0", cmd: "node server.js" }],
  tcpConnections: "42",
  timestamp: "2026-05-30 10:00:00",
};

describe("MonitoringPage", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps CPU usage visible when the platform has no load average and accepts real zeroes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.get)
      .mockResolvedValueOnce({ ...stats, platform: "win32", cpu: { ...stats.cpu, usage: "95.4%", loadAvg: null } })
      .mockResolvedValue({ ...stats, cpu: { ...stats.cpu, loadAvg: ["0.00", "0.00", "0.00"] } });
    render(<MonitoringPageClient />);
    expect(await screen.findByText("此平台不提供平均负载")).toBeVisible();
    expect(screen.getByText("95.4%")).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText("0.00 / 0.00 / 0.00")).toBeVisible();
  });

  it("asks every five seconds while auto refresh is on, and not while it is off or the tab is hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    vi.mocked(api.get).mockResolvedValue(stats);
    const view = render(<MonitoringPageClient />);
    expect(await screen.findByText("vps-1")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(api.get).toHaveBeenCalledTimes(2);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.get).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(api.get).toHaveBeenCalledTimes(3);
    await user.click(screen.getByRole("button", { name: /自动刷新中/ }));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.get).toHaveBeenCalledTimes(3);
    view.unmount();
    visibility.mockRestore();
  });

  it("keeps the last usable metrics when an answer is malformed, and says so", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce(stats).mockResolvedValueOnce({ cpu: null });
    render(<MonitoringPageClient />);
    expect(await screen.findByText("vps-1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByRole("status")).toHaveTextContent("上次刷新失败");
    expect(screen.getByText("vps-1")).toBeInTheDocument();
  });

  it("honors manual-only preferences without asking again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
    vi.mocked(api.get).mockResolvedValue(stats);
    render(<MonitoringPageClient />);
    expect(await screen.findByText("vps-1")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it("ends the loading state when the initial request never settles", async () => {
    vi.useFakeTimers();
    localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
    vi.mocked(api.get).mockImplementation(() => new Promise(() => {}));
    const view = render(<MonitoringPageClient />);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_001); });
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    expect(vi.mocked(api.get).mock.calls[0]![1]?.signal?.aborted).toBe(true);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("surfaces the monitoring API error reason and lets operators retry", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get)
      .mockRejectedValueOnce(new Error("监控采集命令超时"))
      .mockResolvedValueOnce(stats);

    render(<MonitoringPageClient />);

    expect(await screen.findByText("无法获取监控数据")).toBeInTheDocument();
    expect(screen.getByText("监控采集命令超时")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(screen.getByText("vps-1")).toBeInTheDocument());
    expect(vi.mocked(api.get)).toHaveBeenCalledTimes(2);
  });

  it("keeps stale stats visible and shows a refresh failure reason", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get)
      .mockResolvedValueOnce(stats)
      .mockRejectedValueOnce(new Error("刷新失败：权限不足"));

    render(<MonitoringPageClient />);

    expect(await screen.findByText("vps-1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "刷新" }));

    expect(await screen.findByText(/上次刷新失败：刷新失败：权限不足/)).toBeInTheDocument();
    expect(screen.getByText("vps-1")).toBeInTheDocument();
  });
});
