import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { buildAttentionChecks } from "@/lib/dashboard/attention";
import { I18nProvider } from "@/lib/i18n/provider";

import { DashboardAttention } from "../dashboard-attention";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

const now = new Date("2026-11-13T12:00:00.000Z");
const renderBlock = (checks: ReturnType<typeof buildAttentionChecks>, locale: "zh" | "en" = "zh") =>
  render(<I18nProvider initialLocale={locale}><DashboardAttention checks={checks} checkedAt="20:00" /></I18nProvider>);

/**
 * The dashboard opened with counters, most of them 0, and nothing said whether anything needed the person
 * looking at it: an alert nobody had acknowledged, a task that failed, a command waiting for approval sat on three other pages.
 */
describe("DashboardAttention", () => {
  it("says all is clear, and what was checked, when nothing is waiting", () => {
    renderBlock(buildAttentionChecks({ openIncidents: [], failedTasks: [], pendingApprovals: [], now }));
    const block = screen.getByRole("region", { name: "一切正常" });
    expect(block).toHaveAttribute("data-attention", "clear");
    expect(within(block).getByText("截至 20:00")).toBeInTheDocument();
    expect(within(block).getByText("没有等待确认的告警")).toBeInTheDocument();
    expect(within(block).getByText("24 小时内没有失败的任务")).toBeInTheDocument();
    expect(within(block).getByText("没有等待你审批的命令")).toBeInTheDocument();
    expect(within(block).queryByRole("link")).not.toBeInTheDocument();
  });

  it("does not call an install with nothing to watch all clear", () => {
    render(<I18nProvider initialLocale="en"><DashboardAttention checks={buildAttentionChecks({ openIncidents: [], failedTasks: [], pendingApprovals: [], now })} checkedAt="20:00" serverState="unconfigured" /></I18nProvider>);
    const block = screen.getByRole("region", { name: "Not set up yet" });
    expect(block).toHaveAttribute("data-attention", "idle");
    expect(screen.queryByText("All clear")).not.toBeInTheDocument();
  });

  it("waits for the first result of a server just added, and says when results stopped coming", () => {
    const server = (waiting: boolean) => ({ id: "a", name: "web-01", state: "unchecked" as const, waiting, lastAnsweredAt: "2026/11/13 19:00" });
    const checks = (waiting: boolean) => buildAttentionChecks({ servers: [server(waiting)], openIncidents: [], failedTasks: null, pendingApprovals: null, now });
    const first = render(<I18nProvider initialLocale="zh"><DashboardAttention checks={checks(true)} checkedAt="20:00" serverState="waiting" /></I18nProvider>);
    expect(screen.getByRole("region", { name: "正在等待第一次检测结果" })).toHaveAttribute("data-attention", "idle");
    expect(screen.getByText("没有发现离线的服务器；1 台还没有检测结果")).toBeInTheDocument();
    first.unmount();
    renderBlock(checks(false));
    expect(screen.getByRole("region", { name: "1 件事需要处理" })).toHaveAttribute("data-attention", "warning");
    expect(screen.getByText("1 台服务器没有新的检测结果")).toBeInTheDocument();
    expect(screen.getByText("web-01 · 最近一次有结果是 2026/11/13 19:00")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看未检测的" })).toHaveAttribute("href", "/servers?status=unchecked");
  });

  it("limits a task-only verdict to the task check", () => {
    renderBlock(buildAttentionChecks({ openIncidents: null, failedTasks: [], pendingApprovals: null, now }), "en");
    expect(screen.getByRole("region", { name: "No failed tasks" })).toHaveAttribute("data-attention", "idle");
    expect(screen.queryByText("All clear")).toBeNull();
  });

  it("counts what is waiting, names the newest of each and links to where it is dealt with", () => {
    renderBlock(buildAttentionChecks({
      openIncidents: [{ title: "web-01 CPU 使用率 ≥ 90%" }, { title: "db-02 离线" }, { title: "cache-01 内存" }],
      failedTasks: [{ title: "备份 db-02", updatedAt: new Date(now.getTime() - 60_000) }],
      pendingApprovals: [],
      now,
    }));
    const block = screen.getByRole("region", { name: "2 件事需要处理" });
    expect(block).toHaveAttribute("data-attention", "danger");

    const alerts = block.querySelector('[data-attention-check="alerts"]') as HTMLElement;
    expect(within(alerts).getByText("3 条告警等待确认")).toBeInTheDocument();
    expect(within(alerts).getByText("最近一条：web-01 CPU 使用率 ≥ 90%")).toBeInTheDocument();
    expect(within(alerts).getByRole("link", { name: "查看告警" })).toHaveAttribute("href", "/alert-rules#incidents");

    const tasks = block.querySelector('[data-attention-check="failedTasks"]') as HTMLElement;
    expect(within(tasks).getByText("24 小时内有 1 个任务失败")).toBeInTheDocument();
    expect(within(tasks).getByRole("link", { name: "查看任务" })).toHaveAttribute("href", "/operation-tasks?status=failed");

    // What was checked and found nothing stays in its place, without a link.
    const approvals = block.querySelector('[data-attention-check="approvals"]') as HTMLElement;
    expect(within(approvals).getByText("没有等待你审批的命令")).toBeInTheDocument();
    expect(within(approvals).queryByRole("link")).not.toBeInTheDocument();
  });

  it("says a busy day's failure count is a lower bound and sends the reader to the task centre for all of them", () => {
    for (const [locale, sentence] of [
      ["zh", "24 小时内至少有 500 个任务失败，完整列表在任务中心"],
      ["en", "Failed tasks (last 24 h): at least 500; the task centre lists them all"],
    ] as const) {
      const { unmount } = renderBlock(buildAttentionChecks({
        openIncidents: null, failedTasks: { count: 500, latest: "备份 db-02", atLeast: true }, pendingApprovals: null, now,
      }), locale);
      const tasks = document.querySelector('[data-attention-check="failedTasks"]') as HTMLElement;
      expect(within(tasks).getByText(sentence)).toBeInTheDocument();
      expect(within(tasks).getByRole("link")).toHaveAttribute("href", "/operation-tasks?status=failed");
      unmount();
    }
  });

  it("takes the waiting tone when only a person's decision is outstanding", () => {
    renderBlock(buildAttentionChecks({ openIncidents: null, failedTasks: null, pendingApprovals: [{ title: "重启 nginx" }], now }), "en");
    const block = screen.getByRole("region", { name: "1 thing needs you" });
    expect(within(block).getByText("Commands waiting for your approval: 1")).toBeInTheDocument();
    expect(block).toHaveAttribute("data-attention", "warning");
    expect(within(block).getByRole("link", { name: "Review" })).toHaveAttribute("href", "/requests");
    // The account cannot see alerts or tasks: those rows are not claimed clear.
    expect(within(block).queryByText("No unacknowledged alerts")).not.toBeInTheDocument();
    expect(within(block).queryByText(/24 h/)).not.toBeInTheDocument();
  });

  it("names a request the platform filed in the reader's language", () => {
    for (const [locale, latest] of [["zh", "最近一条：部署：升级 nginx"], ["en", "Latest: Deployment: 升级 nginx"]] as const) {
      const { unmount } = renderBlock(buildAttentionChecks({ openIncidents: null, failedTasks: null, pendingApprovals: [{ title: "Deployment: 升级 nginx" }], now }), locale);
      expect(screen.getByText(latest)).toBeInTheDocument();
      unmount();
    }
  });

  it("is not drawn for an account that can see none of the checks", () => {
    const { container } = renderBlock([]);
    expect(container).toBeEmptyDOMElement();
  });

  it("names the servers that do not answer, since when for a single one, and counts their alerts once", () => {
    const servers = [
      { id: "a", name: "r3-down", state: "offline" as const, lastAnsweredAt: "2026/11/13 09:40" },
      { id: "b", name: "r7-new", state: "unmanageable" as const, lastAnsweredAt: null },
      { id: "c", name: "r8-db", state: "unmanageable" as const, lastAnsweredAt: null },
    ];
    renderBlock(buildAttentionChecks({
      servers, openIncidents: { count: 1, latest: "r3-down 服务器离线", href: "/alert-rules?incident=i1", serverIds: ["a"] }, failedTasks: null, pendingApprovals: null, now,
    }));
    const block = screen.getByRole("region", { name: "2 件事需要处理" });
    expect(within(block).getByText("1 台服务器没有回应")).toBeInTheDocument();
    expect(within(block).getByText("r3-down · 自 2026/11/13 09:40 起没有回应")).toBeInTheDocument();
    expect(within(block).getByText("r7-new、r8-db")).toBeInTheDocument();
    expect(within(block).getByRole("link", { name: "查看离线的" })).toHaveAttribute("href", "/servers?status=offline");
    expect(within(block).getByRole("link", { name: "查看告警" })).toHaveAttribute("href", "/alert-rules?incident=i1");
  });
});
