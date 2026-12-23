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
