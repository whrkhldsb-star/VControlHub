import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { I18nProvider } from "@/lib/i18n/provider";
import type { SetupChecklistItem } from "@/lib/dashboard/setup-checklist";
import { DashboardSetupChecklist, SETUP_CHECKLIST_DISMISS_KEY, SetupChecklistReopenButton } from "../dashboard-setup-checklist";

const items: SetupChecklistItem[] = [
  { id: "servers", done: true, href: "/servers", permission: "server:write" },
  { id: "alertRules", done: false, href: "/alert-rules", permission: "notification:manage" },
  { id: "notificationOutbound", done: false, href: "/settings#notifications", permission: "user:manage" },
  { id: "backupSchedule", done: false, href: "/backups", permission: "backup:read" },
  { id: "costMonthly", done: false, href: "/servers", permission: "server:write" },
];

describe("DashboardSetupChecklist", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("renders pending first-setup items with deep links", async () => {
    render(
      <I18nProvider initialLocale="zh">
        <DashboardSetupChecklist items={items} />
      </I18nProvider>,
    );
    expect(await screen.findByRole("heading", { name: /首次设置/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /告警规则/ })).toHaveAttribute("href", "/alert-rules");
    expect(screen.getByRole("link", { name: /通知外发/ })).toHaveAttribute("href", "/settings#notifications");
  });

  it("[U5-17] tells an account with only platform-assigned servers who keeps their monthly cost, as a step it need not take", async () => {
    render(
      <I18nProvider initialLocale="zh">
        <DashboardSetupChecklist items={[...items.slice(0, 4), { id: "costEntries", done: true, href: "/cost-summary", permission: "server:write" }]} />
      </I18nProvider>,
    );
    expect(await screen.findByText("还有 3 项建议完成，配置后告警/备份/成本才能真正工作。")).toBeInTheDocument();
    expect(screen.queryByText("填写服务器月费")).not.toBeInTheDocument();
    const row = screen.getByRole("link", { name: /服务器月费由平台维护.*其他费用可以在成本页手工录入/, hidden: true });
    expect(row).toHaveAttribute("href", "/cost-summary");
    expect(row.closest("details")).not.toBeNull();
  });

  it("hides after dismiss and persists in localStorage", async () => {
    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="zh">
        <DashboardSetupChecklist items={items} />
      </I18nProvider>,
    );
    expect(await screen.findByRole("heading", { name: /首次设置/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /稍后再说|Dismiss/i }));
    expect(screen.queryByRole("heading", { name: /首次设置/ })).not.toBeInTheDocument();
    expect(window.localStorage.getItem(SETUP_CHECKLIST_DISMISS_KEY)).toBe("1");
  });

  it("comes back from the header action after it was hidden", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem("vch.setupChecklist.dismissed", "1");
    render(
      <I18nProvider initialLocale="en">
        <SetupChecklistReopenButton pending={4} />
        <DashboardSetupChecklist items={items} />
      </I18nProvider>,
    );
    expect(screen.queryByRole("heading", { name: /First-setup checklist/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Show setup guide/ }));
    expect(await screen.findByRole("heading", { name: /First-setup checklist/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show setup guide/ })).not.toBeInTheDocument();
  });

  it("renders nothing when every item is done", () => {
    const done = items.map((i) => ({ ...i, done: true }));
    const { container } = render(
      <I18nProvider initialLocale="zh">
        <DashboardSetupChecklist items={done} />
      </I18nProvider>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("distinguishes pending and completed setup items in accessible link names and tucks completed ones into a disclosure", async () => {
    render(
      <I18nProvider initialLocale="en">
        <DashboardSetupChecklist items={items} />
      </I18nProvider>,
    );
    expect(await screen.findByRole("link", { name: /Enable alert rules.*\(Pending\)/ })).toBeInTheDocument();
    const completedLink = screen.getByRole("link", { name: /Add a server.*\(Completed\)/, hidden: true });
    expect(completedLink.closest("details")).not.toHaveAttribute("open");
    expect(completedLink.closest("details")?.querySelector("summary")).toHaveTextContent("Completed steps 1");
  });
});
