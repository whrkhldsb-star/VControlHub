import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { ServerTraffic } from "@/lib/monitoring/server-traffic";
import { ServerTrafficSection } from "../server-traffic";

const receivedAt = Date.parse("2026-12-20T04:00:00.000Z");
const server = (serverName: string, extra: Partial<ServerTraffic> = {}): ServerTraffic => ({
  serverId: serverName, serverName, host: `${serverName}.test`, state: "online", sampledAt: "2026-12-20T03:58:00.000Z", iface: "eth0",
  rxRate: 2048, txRate: 1024, rxBytes: 10, txBytes: 10, monthRxBytes: 1024 ** 3, monthTxBytes: 2 * 1024 ** 3, monthSince: null, quotaBytes: null, quotaMode: "sum", ...extra,
});
const show = (servers: ServerTraffic[]) => renderWithI18n(<ServerTrafficSection data={{ servers, truncated: false, receivedAt }} loading={false} error="" />);
const row = (name: string) => within(document.querySelector<HTMLElement>(`[data-server-traffic="${name}"]`)!);

describe("the servers on the traffic page", () => {
  it("puts the busiest of the month first and adds all servers up", () => {
    show([server("quiet", { monthRxBytes: 1024, monthTxBytes: 1024 }), server("busy", { monthRxBytes: String(5 * 1024 ** 4) }), server("mid")]);
    expect([...document.querySelectorAll("[data-server-traffic]")].map((item) => item.getAttribute("data-server-traffic"))).toEqual(["busy", "mid", "quiet"]);
    const total = within(screen.getByRole("heading", { name: "全部服务器" }).closest<HTMLElement>("[data-card]")!);
    expect(total.getByText("6.0 KB/s")).toBeInTheDocument();
    expect(total.getByText("3.0 KB/s")).toBeInTheDocument();
    expect(total.getByText("5.00 TB")).toBeInTheDocument();
  });

  it("shows how much of the allowance is used, counted as the provider counts it", () => {
    show([server("capped", { quotaBytes: 4 * 1024 ** 3, quotaMode: "out" })]);
    expect(row("capped").getByText("50% · 2.00 GB / 4.00 GB")).toBeInTheDocument();
    expect(row("capped").getByRole("progressbar", { name: "capped 本月流量配额用量" })).toHaveAttribute("aria-valuenow", "50");
  });

  it("says that a server is offline, no longer sampled or not sampled yet, and shows no rate for it", () => {
    show([
      server("gone", { state: "offline", rxRate: null, txRate: null, sampledAt: "2026-12-20T01:00:00.000Z" }),
      server("silent", { state: "stale", rxRate: null, txRate: null }),
      server("new", { state: "unknown", rxRate: null, txRate: null, sampledAt: null, iface: null, monthRxBytes: null, monthTxBytes: null }),
    ]);
    expect(row("gone").getByText("离线")).toBeInTheDocument();
    expect(row("gone").getByText("3 小时前采样")).toBeInTheDocument();
    expect(row("gone").queryByText(/KB\/s/)).not.toBeInTheDocument();
    expect(row("silent").getByText("采样中断")).toBeInTheDocument();
    expect(row("new").getByText("等待采样")).toBeInTheDocument();
    expect(row("new").getByText("还没有采样")).toBeInTheDocument();
  });
});
