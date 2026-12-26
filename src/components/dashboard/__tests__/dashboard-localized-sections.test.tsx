import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n/provider";
import {
  DashboardLocalizedHeader,
  DashboardQuickLinks,
  DashboardRecentActivity,
  DashboardServerHero,
  DashboardStatsSection,
} from "../dashboard-localized-sections";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

function renderWithLocale(ui: React.ReactNode, locale: "zh" | "en" = "zh") {
  return render(<I18nProvider initialLocale={locale}>{ui}</I18nProvider>);
}

describe("localized dashboard sections", () => {
  it("renders dashboard summary sections in English when the active locale is English", () => {
    renderWithLocale(
      <>
        <DashboardLocalizedHeader />
        <DashboardServerHero summary={{ total: 3, enabled: 2, disabled: 1, sshKey: 2, directGateway: 1 }} />
        <DashboardStatsSection
          storage={{ serverTotal: 3, serverEnabled: 2, totalNodes: 4, totalEntries: 99 }}
          queue={{
            pendingApprovals: 5,
            downloads: { running: 1, completed: 7, failed: 2 },
            unreadNotifications: 6,
            activeScheduledTasks: 4,
          }}
        />
        <DashboardQuickLinks
          pendingApprovals={5}
          downloads={{ running: 1, completed: 7, failed: 2 }}
          unreadNotifications={6}
          activeScheduledTasks={4}
        />
      </>,
      "en",
    );

    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
    // The account is named by the user menu; the header said "Current user: alice" again.
    expect(screen.queryByText(/Current user/)).not.toBeInTheDocument();
    expect(screen.getByText("Server status overview")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Servers" })[0]).toHaveAttribute("href", "/servers");
    expect(screen.getByText("Operations queue")).toBeInTheDocument();
    expect(screen.getByText("1 running · 7 completed · 2 failed · Completed and failed: last 7 days")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Downloads/ })).toHaveAttribute("href", "/downloads");
    expect(screen.getByText("5 pending")).toBeInTheDocument();
    expect(screen.queryByText("仪表盘")).not.toBeInTheDocument();
  });

  it("renders recent activity with JSON-safe server data and localized labels", () => {
    renderWithLocale(
      <DashboardRecentActivity
        recentRequests={[
          {
            id: "req-1",
            title: "Restart service",
            command: "systemctl restart demo",
            status: "PENDING_APPROVAL",
            isAssistantInitiated: true,
            requester: { username: "alice", displayName: null },
            targetCount: 2,
          },
        ]}
        recentAuditLogs={[
          {
            id: "audit-1",
            action: "LOGIN",
            severity: "INFO",
            actorType: "USER",
            actor: { username: "bob", displayName: "Bob" },
            createdAt: "2026-05-31T00:00:00.000Z",
            formattedCreatedAt: "2026/05/31 08:00:00",
          },
          {
            id: "audit-2",
            action: "AI_REVIEW",
            severity: "INFO",
            actorType: "ASSISTANT",
            actor: null,
            createdAt: "2026-05-31T00:01:00.000Z",
            formattedCreatedAt: "2026/05/31 08:01:00",
          },
        ]}
      />,
      "en",
    );

    expect(screen.getByRole("heading", { name: "Recent approvals" })).toBeInTheDocument();
    expect(screen.getByText("alice · assistant")).toBeInTheDocument();
    expect(screen.getByText("2 targets")).toBeInTheDocument();
    expect(screen.getByText("systemctl restart demo")).toBeInTheDocument();

    const auditLink = screen.getByRole("link", { name: "View all" });
    expect(auditLink).toHaveAttribute("href", "/audit");
    const auditTime = within(screen.getByText("LOGIN").closest("div") as HTMLElement).getByText("2026/05/31 08:00:00");
    expect(auditTime).toHaveAttribute("dateTime", "2026-05-31T00:00:00.000Z");
    expect(screen.getByText("assistant")).toBeInTheDocument();
  });

  // Invariant guards: only ONE element may claim a given data-dashboard-widget id
  // (the customize grid uses the attribute as a CSS selector — duplicates would
  // reorder / hide multiple widgets together). Header and StatsSection are
  // intentionally outside the customizable grid; they must NOT advertise an id.
  it("exposes exactly one customizable widget per id from the dashboard sections", () => {
    const { container } = renderWithLocale(
      <>
        <DashboardLocalizedHeader />
        <DashboardServerHero summary={{ total: 3, enabled: 2, disabled: 1, sshKey: 2, directGateway: 1 }} />
        <DashboardStatsSection
          storage={{ serverTotal: 3, serverEnabled: 2, totalNodes: 4, totalEntries: 99 }}
          queue={{
            pendingApprovals: 5,
            downloads: { running: 1, completed: 7, failed: 2 },
            unreadNotifications: 6,
            activeScheduledTasks: 4,
          }}
        />
        <DashboardQuickLinks
          pendingApprovals={5}
          downloads={{ running: 1, completed: 7, failed: 2 }}
          unreadNotifications={6}
          activeScheduledTasks={4}
        />
      </>,
    );

    const header = container.querySelector("header");
    expect(header?.hasAttribute("data-dashboard-widget")).toBe(false);

    const stats = container.querySelectorAll("[data-dashboard-widget='server-status']");
    expect(stats).toHaveLength(1);
  });
});

describe("dashboard download indicator", () => {
  it("counts queued (PENDING) downloads instead of showing zero", () => {
    renderWithLocale(
      <DashboardStatsSection
        storage={{ serverTotal: 1, serverEnabled: 1, totalNodes: 1, totalEntries: 1 }}
        queue={{
          pendingApprovals: 0,
          downloads: { running: 0, pending: 1, completed: 0, failed: 0 },
          unreadNotifications: 0,
          activeScheduledTasks: 0,
        }}
      />,
      "en",
    );
    expect(screen.getAllByText("1 queued").length).toBeGreaterThan(0);
  });
});

describe("role-based dashboard section visibility", () => {
  const sampleStorage = { serverTotal: 0, serverEnabled: 0, totalNodes: 0, totalEntries: 0 };
  const sampleQueue = {
    pendingApprovals: 0,
    downloads: null,
    unreadNotifications: 2,
    activeScheduledTasks: 0,
  };

  it("filters stats metrics and links by permission and collapses to one column when only one group remains", () => {
    const { container, rerender } = renderWithLocale(
      <DashboardStatsSection
        storage={{ serverTotal: 0, serverEnabled: 0, totalNodes: 3, totalEntries: 42 }}
        queue={{ ...sampleQueue, downloads: { running: 1, completed: 2, failed: 0 } }}
        visible={{ servers: false, storage: true, commands: false }}
      />,
      "en",
    );

    expect(screen.getByText("Core resources")).toBeInTheDocument();
    expect(screen.getByText("Operations queue")).toBeInTheDocument();
    expect(screen.queryByText("Servers")).not.toBeInTheDocument();
    expect(screen.queryByText("Pending approvals")).not.toBeInTheDocument();
    expect(screen.queryByText("Active schedules")).not.toBeInTheDocument();
    const hrefs = [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual(["/files", "/files", "/downloads", "/notifications"]);

    // Command-only viewer: Core resources has zero permitted items and disappears; Operations queue takes full width.
    rerender(
      <I18nProvider initialLocale="en">
        <DashboardStatsSection
          storage={sampleStorage}
          queue={{ ...sampleQueue, pendingApprovals: 3, activeScheduledTasks: 1 }}
          visible={{ servers: false, storage: false, commands: true }}
        />
      </I18nProvider>,
    );
    expect(screen.queryByText("Core resources")).not.toBeInTheDocument();
    expect(screen.getByText("Operations queue")).toBeInTheDocument();
    expect(container.firstElementChild?.className).not.toContain("xl:grid-cols-");
    const cmdHrefs = [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(cmdHrefs).toEqual(["/requests", "/notifications", "/scheduled-tasks"]);
  });

  it("adapts quick-link columns to the permitted link count", () => {
    const { container, rerender } = renderWithLocale(
      <DashboardQuickLinks {...sampleQueue} visible={{ servers: false, storage: false, commands: false }} />,
      "en",
    );
    const section = container.querySelector('[data-dashboard-widget="quick-links"]')!;
    expect(section.className).not.toContain("sm:grid-cols-2");
    expect(section.className).not.toContain("lg:grid-cols-3");
    expect([...section.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/notifications"]);

    rerender(
      <I18nProvider initialLocale="en">
        <DashboardQuickLinks {...sampleQueue} visible={{ servers: true, storage: false, commands: false }} />
      </I18nProvider>,
    );
    const twoCol = container.querySelector('[data-dashboard-widget="quick-links"]')!;
    expect(twoCol.className).toContain("sm:grid-cols-2");
    expect(twoCol.className).not.toContain("lg:grid-cols-3");
  });

  it("shows only permitted recent activity panels, uses a single column for one panel, and hides when neither is permitted", () => {
    const { container, rerender } = renderWithLocale(
      <DashboardRecentActivity
        recentRequests={[]}
        recentAuditLogs={null}
      />,
      "en",
    );

    expect(screen.getByRole("heading", { name: "Recent approvals" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Recent operation logs" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "View all" })).not.toBeInTheDocument();
    expect(container.querySelector('[data-dashboard-widget="audit-log"]')?.className).not.toContain("lg:grid-cols-2");

    rerender(
      <I18nProvider initialLocale="en">
        <DashboardRecentActivity
          recentRequests={null}
          recentAuditLogs={[]}
        />
      </I18nProvider>,
    );
    expect(screen.queryByRole("heading", { name: "Recent approvals" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Recent operation logs" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View all" })).toHaveAttribute("href", "/audit");
    expect(container.querySelector('[data-dashboard-widget="audit-log"]')?.className).not.toContain("lg:grid-cols-2");

    rerender(
      <I18nProvider initialLocale="en">
        <DashboardRecentActivity
          recentRequests={null}
          recentAuditLogs={null}
        />
      </I18nProvider>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
