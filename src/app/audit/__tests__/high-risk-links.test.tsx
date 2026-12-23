import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/page-guard", () => ({
  requirePagePermission: vi.fn(async () => ({ userId: "u1", username: "u1", roles: ["admin"], currentTeamId: null, mustChangePassword: false })),
}));
vi.mock("@/lib/audit/service", () => ({
  HIGH_RISK_AUDIT_ACTIONS: ["command.submit", "storage.file_delete"],
  getAuditStats: vi.fn(async () => ({
    bySeverity: { INFO: 9, WARNING: 1 }, byAction: {}, highRiskByAction: { "command.submit": 1, "storage.file_delete": 2 }, recentCount: 0, total: 10,
  })),
}));
vi.mock("@/lib/i18n/translations", async (original) => ({
  ...await original<typeof import("@/lib/i18n/translations")>(), getServerLocale: async () => "zh",
}));
vi.mock("../audit-client", () => ({ AuditLogClient: () => null }));

import AuditPage from "../page";

describe("the audit page's high-risk quick links", () => {
  it("opens the submitted commands it counted, those of high or critical risk, and every entry of the other actions", async () => {
    render(await AuditPage());
    const links = screen.getAllByRole("link").map((link) => link.getAttribute("href"));
    expect(links).toContain("/audit?action=command.submit&severity=ELEVATED");
    expect(links).toContain("/audit?action=storage.file_delete");
  });
});
