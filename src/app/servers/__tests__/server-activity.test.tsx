import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { ServerDiagnosisPanel } from "../server-diagnosis";
import { ServerActivity } from "../server-activity";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

describe("ServerActivity", () => {
  it("loads adjacent periods only when expanded and links related operations", async () => {
    vi.mocked(api.get).mockClear().mockResolvedValueOnce({
      current: { samples: 2, cpuAverage: 67, lastSample: "2026-12-30T00:00:00Z", offline: 0 }, previous: { cpuAverage: 22 },
      deployments: [{ id: "dep", at: "2026-12-30T00:00:00Z", status: "COMPLETED" }], lastSevenDays: [],
    });
    render(<ServerDiagnosisPanel serverId="srv" />);
    expect(api.get).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText("近 24 小时诊断"));
    expect(await screen.findByText("前 24 小时 22%")).toBeVisible();
    await userEvent.click(screen.getByRole("heading", { name: "同期部署、告警与命令 1" }));
    expect(screen.getByRole("link", { name: "部署" }).getAttribute("href")).toContain("dep");
    vi.mocked(api.get).mockClear();
  });
  it("reads on demand, links the exact request and incident, and opens the selected backup", async () => {
    const at = "2026-01-01T12:00:00.000Z";
    const open = vi.fn();
    vi.mocked(api.get).mockResolvedValueOnce({ activity: [
      { id: "i/a", kind: "incident", at, metric: "cpu_usage", ruleName: "watch CPU", status: "ACKNOWLEDGED" },
      { id: "c/b", kind: "command", at, title: null, status: "FAILED", requestStatus: "FAILED", outcomeUnknown: true },
      { id: "rec-1", kind: "backup", at, backupType: "nginx-config", status: "COMPLETED" },
    ] });
    render(<ServerActivity serverId="srv/1" onOpenBackup={open} />);
    expect(api.get).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText("近期活动"));
    const items = await screen.findAllByRole("listitem");
    expect(api.get).toHaveBeenCalledWith("/api/servers/srv%2F1/activity", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(items[0]).toHaveTextContent("CPU 使用率 · watch CPU");
    expect(within(items[0]!).getByRole("link")).toHaveAttribute("href", "/alert-rules?incident=i%2Fa");
    expect(items[1]).toHaveTextContent("命令标题已隐藏");
    expect(within(items[1]!).getByRole("link")).toHaveAttribute("href", "/requests?requestId=c%2Fb");
    await userEvent.click(within(items[2]!).getByRole("button"));
    expect(open).toHaveBeenCalledWith("rec-1");
  });

  it("shows a failed read separately from an empty history and retries", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ activity: [] });
    render(<ServerActivity serverId="srv" />, { locale: "en" });
    await userEvent.click(screen.getByText("Recent activity"));
    expect(await screen.findByText("Offline")).toBeVisible();
    expect(screen.queryByText("No visible activity yet.")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("No visible activity yet.")).toBeVisible();
    expect(screen.queryByText("Offline")).toBeNull();
  });
});
