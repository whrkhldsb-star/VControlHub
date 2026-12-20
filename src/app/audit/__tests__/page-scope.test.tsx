import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requirePagePermission } = vi.hoisted(() => ({ requirePagePermission: vi.fn() }));

vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission }));
vi.mock("@/lib/audit/service", () => ({
  HIGH_RISK_AUDIT_ACTIONS: [],
  getAuditStats: vi.fn(async () => ({ bySeverity: {}, byAction: {}, highRiskByAction: {}, recentCount: 0, total: 0 })),
}));
vi.mock("@/lib/i18n/translations", async (original) => ({
  ...await original<typeof import("@/lib/i18n/translations")>(), getServerLocale: async () => "zh",
}));
vi.mock("../audit-client", () => ({ AuditLogClient: () => null }));

import AuditPage from "../page";

const member = { userId: "u1", username: "u1", roles: [], currentTeamId: "team_a", mustChangePassword: false };

describe("the audit page's scope sentence", () => {
  beforeEach(() => vi.clearAllMocks());

  it("[D2] tells a member which events are left out, servers a command or job reached included", async () => {
    requirePagePermission.mockResolvedValue({ ...member, permissions: ["audit:read", "server:read"] });
    render(await AuditPage());
    expect(screen.getByText(/不含涉及你无权查看的服务器的事件，包括命令、同步任务、定时任务或指标触发的 Playbook 所涉及的服务器。已删除服务器的历史仍会显示。/)).toBeVisible();
  });

  it("[D2] tells a member without server access that every server event is left out", async () => {
    requirePagePermission.mockResolvedValue({ ...member, permissions: ["audit:read"] });
    render(await AuditPage());
    expect(screen.getByText("你没有服务器查看权限，列表、统计、搜索和导出不含任何涉及服务器的事件。")).toBeVisible();
  });

  it("describes the whole trail to a platform administrator", async () => {
    requirePagePermission.mockResolvedValue({ ...member, roles: ["admin"] });
    render(await AuditPage());
    expect(screen.getByText("平台操作追踪与安全审计")).toBeVisible();
    expect(screen.queryByText(/无权查看的服务器/)).toBeNull();
  });
});
