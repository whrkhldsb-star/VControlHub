import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NavigationVisibilityProvider } from "@/components/navigation-visibility";
import { I18nProvider } from "@/lib/i18n/provider";

vi.mock("@/lib/http/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/http/api-client")>()),
  api: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("@/lib/auth/require-session", () => ({
  requireSession: vi.fn(),
}));

vi.mock("@/lib/server/service", () => ({
  listServerProfiles: vi.fn(async () => [
    {
      id: "srv_1",
      name: "prod-1",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      enabled: true,
      sshKey: { id: "key_1", name: "root-key", fingerprint: "SHA256:abc" },
    },
  ]),
}));

vi.mock("@/lib/server/fleet-state", () => ({
  serversNotOnlineOf: vi.fn(async () => []),
}));

vi.mock("@/lib/storage", () => ({
  getStorageOverview: vi.fn(async () => ({
    stats: { totalNodes: 2, totalEntries: 15 },
  })),
}));

vi.mock("@/lib/notification/service", () => ({
  getUnreadCount: vi.fn(async () => 3),
}));

vi.mock("@/lib/notification/platform-channels", () => ({
  configuredPlatformChannels: vi.fn(async () => []),
}));

vi.mock("@/lib/backup/service", () => ({
  getBackupSetup: vi.fn(async () => ({
    activeSchedule: true, backupId: "b1", failedBackupId: null, backupRunning: false,
    drill: { id: "d1", outcome: "failed" },
  })),
}));

vi.mock("@/lib/announcement/service", () => ({
  listActiveAnnouncements: vi.fn(async () => []),
}));

vi.mock("@/lib/settings/service", () => ({
  getSetting: vi.fn(async () => "true"),
}));

vi.mock("@/lib/dashboard/attention-queries", () => ({
  dashboardCommands: vi.fn(async () => ({
    requests: [
      {
        id: "req_1",
        title: "Deploy release",
        command: "systemctl restart app",
        requesterId: "u_1",
        requester: { id: "u_1", username: "alice", displayName: "Alice" },
        status: "COMPLETED",
        isAssistantInitiated: false,
        targetCount: 1,
      },
    ],
    pendingApprovals: 1,
    review: { count: 1, latest: "Deploy release" },
  })),
  openIncidentSummary: vi.fn(async () => null),
  failedTaskSummary: vi.fn(async () => null),
}));

vi.mock("@/lib/dashboard/download-summary", () => ({
  downloadSummary: vi.fn(async () => ({ totals: { COMPLETED: 4 }, days: [] })),
}));

vi.mock("@/lib/monitoring/dashboard", () => ({
  dashboardStats: vi.fn(async () => ({
    recentAuditLogs: [],
    activeScheduledTasks: 0,
    enabledAlertRuleCount: null,
    serversWithMonthlyCost: 0,
    editableServerCount: null,
  })),
}));

vi.mock("@/lib/audit/command-title", async (original) => ({
  ...(await original<typeof import("@/lib/audit/command-title")>()),
  resolveCommandBodyOwners: vi.fn(async () => new Map([["req_1", "u_1"]])),
}));

import { requireSession } from "@/lib/auth/require-session";
import { api } from "@/lib/http/api-client";
import { getBackupSetup } from "@/lib/backup/service";
import { dashboardCommands } from "@/lib/dashboard/attention-queries";
import { resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { getStorageOverview } from "@/lib/storage";
import { listServerProfiles } from "@/lib/server/service";
import { DashboardContent } from "../dashboard-content";

const apiGetMock = vi.mocked(api.get);

describe("DashboardContent role visibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    apiGetMock.mockImplementation(async (url) => {
      if (String(url) === "/api/preferences") {
        return { dashboardWidgets: ["server-status", "quick-links", "analytics", "audit-log"] };
      }
      return { servers: [], downloads: [], audit: [], imageBed: [] };
    });
  });

  it("hides unauthorized stats, hero, analytics, recent activity, links, and widget toggles for an unprivileged role", async () => {
    vi.mocked(requireSession).mockResolvedValueOnce({
      userId: "u_min",
      username: "minimal",
      roles: [],
      permissions: [],
      currentTeamId: "team_1",
      mustChangePassword: false,
    });

    const { container } = render(
      <I18nProvider initialLocale="en">{await DashboardContent({ sessionPath: "/dashboard" })}</I18nProvider>,
    );

    await waitFor(() => expect(apiGetMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));
    expect(apiGetMock).not.toHaveBeenCalledWith("/api/dashboard/analytics?type=all", expect.anything());
    for (const read of [dashboardCommands, resolveCommandBodyOwners, getStorageOverview, listServerProfiles]) {
      expect(read).not.toHaveBeenCalled();
    }

    expect(screen.queryByText("Server status overview")).not.toBeInTheDocument();
    expect(screen.queryByText("Core resources")).not.toBeInTheDocument();
    expect(screen.queryByText("Data trends")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Recent approvals" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Recent operation logs" })).not.toBeInTheDocument();

    expect(screen.getByText("Operations queue")).toBeInTheDocument();
    expect(screen.getByText("Unread notifications")).toBeInTheDocument();

    expect(getBackupSetup).not.toHaveBeenCalled();
    for (const forbiddenHref of ["/servers", "/files", "/downloads", "/requests", "/scheduled-tasks", "/audit", "/operation-tasks", "/backups"]) {
      expect(container.querySelector(`a[href="${forbiddenHref}"]`)).toBeNull();
    }

    fireEvent.click(screen.getByRole("button", { name: "Edit layout" }));
    const customizeRegion = screen.getByRole("region", { name: "Customize dashboard" });
    expect(within(customizeRegion).getAllByRole("listitem").map((li) => li.getAttribute("data-widget-row"))).toEqual(["quick-links"]);
  });

  it("links a failed restore drill to its report only when the administrator can read tasks", async () => {
    vi.mocked(requireSession).mockResolvedValueOnce({
      userId: "admin", username: "admin", roles: ["admin"], currentTeamId: null, permissions: ["task:read"], mustChangePassword: false,
    });
    render(<I18nProvider initialLocale="en">{await DashboardContent({ sessionPath: "/" })}</I18nProvider>);
    expect(await screen.findByRole("link", { name: /Resolve a failed drill/ })).toHaveAttribute("href", "/operation-tasks?task=job%3Ad1");
    expect(getBackupSetup).toHaveBeenCalledTimes(1);
  });

  it.each([
    { admin: true, health: true },
    { admin: true, health: false },
    { admin: false, health: true },
  ])("offers the platform self-check only with platform and health access ($admin, $health)", async ({ admin, health }) => {
    vi.mocked(requireSession).mockResolvedValueOnce({
      userId: "setup", username: "setup", roles: admin ? ["admin"] : [], currentTeamId: "team_1", mustChangePassword: false,
      permissions: health ? ["server:write", "health:read"] : ["server:write"],
    });
    render(<I18nProvider initialLocale="en">{await DashboardContent({ sessionPath: "/dashboard" })}</I18nProvider>);
    const checklist = await screen.findByRole("region", { name: "First-setup checklist" });
    const link = within(checklist).queryByRole("link", { name: "System self-check" });
    if (admin && health) expect(link).toHaveAttribute("href", "/health");
    else expect(link).toBeNull();
    expect(apiGetMock).not.toHaveBeenCalledWith("/api/system-health", expect.anything());
  });

  it("shows aggregate health trends without disclosing the server inventory", async () => {
    vi.mocked(requireSession).mockResolvedValueOnce({
      userId: "health", username: "health", roles: [], permissions: ["health:read"], currentTeamId: "team_1", mustChangePassword: false,
    });
    const { container } = render(
      <I18nProvider initialLocale="en">{await DashboardContent({ sessionPath: "/" })}</I18nProvider>,
    );
    expect(await screen.findByText("Server resources, last 24 hours")).toBeVisible();
    expect(screen.queryByText("Server status overview")).toBeNull();
    expect(container.querySelector('a[href="/servers"]')).toBeNull();
    expect(listServerProfiles).not.toHaveBeenCalled();
    expect(screen.queryByText("Audit activity, last 30 days")).toBeNull();
  });

  it("lets a command reader customize recent approvals without offering audit logs", async () => {
    vi.mocked(requireSession).mockResolvedValueOnce({
      userId: "u_1", username: "alice", roles: [], permissions: ["command:read"], currentTeamId: "team_1", mustChangePassword: false,
    });
    const { container } = render(
      <I18nProvider initialLocale="en">{await DashboardContent({ sessionPath: "/" })}</I18nProvider>,
    );
    await waitFor(() => expect(apiGetMock).toHaveBeenCalledWith("/api/preferences", expect.anything()));
    expect(screen.getByRole("heading", { name: "Recent approvals" })).toBeVisible();
    expect(screen.getByText("Deploy release")).toBeVisible();
    expect(screen.queryByText(/^[0-9]+ targets?$/)).toBeNull();
    expect(container.querySelector('a[href="/audit"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit layout" }));
    const toolbar = within(screen.getByRole("region", { name: "Customize dashboard" }));
    expect(toolbar.getByText("Recent approvals")).toBeVisible();
    expect(toolbar.queryByText("Recent audit log")).toBeNull();
    expect(apiGetMock).not.toHaveBeenCalledWith("/api/dashboard/analytics?type=all", expect.anything());
  });

  it("preserves permitted dashboard links when hidden only from navigation", async () => {
    vi.mocked(requireSession).mockResolvedValueOnce({
      userId: "u_1",
      username: "ops",
      roles: [],
      permissions: ["storage:read", "command:read", "audit:read"],
      currentTeamId: "team_1",
      mustChangePassword: false,
    });

    const { container } = render(
      <I18nProvider initialLocale="en">
        <NavigationVisibilityProvider hiddenPages={["/files", "/downloads", "/requests", "/scheduled-tasks", "/audit"]}>
          {await DashboardContent({ sessionPath: "/dashboard" })}
        </NavigationVisibilityProvider>
      </I18nProvider>,
    );

    expect(await screen.findByText("Download tasks, last 7 days")).toBeVisible();
    // Server overview and server links remain absent because server:read is missing.
    expect(screen.queryByText("Server status overview")).not.toBeInTheDocument();
    expect(container.querySelector('a[href="/servers"]')).toBeNull();

    // Permitted dashboard stats, quick links, and audit link remain visible despite navigation.hiddenPages.
    for (const permittedHref of ["/files", "/downloads", "/requests", "/scheduled-tasks", "/audit"]) {
      expect(container.querySelector(`a[href="${permittedHref}"]`)).not.toBeNull();
    }

    // Navigation feature map still respects navigation.hiddenPages.
    const featureMap = screen.getByRole("heading", { name: "Feature map" }).closest("details")!;
    expect(featureMap.querySelector('a[href="/files"]')).toBeNull();
    expect(featureMap.querySelector('a[href="/audit"]')).toBeNull();
  });
});
