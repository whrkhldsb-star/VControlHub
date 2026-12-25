import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const { getPublicStatusMock, getUptimeMock, customerMock } = vi.hoisted(() => ({
  getPublicStatusMock: vi.fn(async () => ({ generatedAt: "2026-10-28T00:00:00.000Z", summary: { overall: "healthy" }, checks: [] })),
  getUptimeMock: vi.fn(async (): Promise<{ servers: Array<{ id: string; name: string }> }> => ({ servers: [] })),
  customerMock: vi.fn(async (session: { currentTeamId: string | null }) => ({ teamId: session.currentTeamId, name: session.currentTeamId ? "青禾科技" : null })),
}));
vi.mock("@/lib/public-status/platform", () => ({ getPublicStatus: getPublicStatusMock }));
vi.mock("@/lib/uptime/internal", () => ({ getAllUptimeDataInternal: getUptimeMock }));
vi.mock("@/lib/team/service", () => ({ currentCustomerLabel: customerMock }));
vi.mock("@/lib/i18n/translations", () => ({
  getServerLocale: async () => "zh",
  t: (key: string, _locale?: string, vars?: Record<string, unknown>) =>
    vars ? `${key}(${Object.entries(vars).map(([name, value]) => `${name}=${String(value)}`).join(", ")})` : key,
}));

import { InternalStatusSection } from "../internal-status-section";

const session = (roles: string[], currentTeamId: string | null) => ({ userId: "u1", username: "u", roles, currentTeamId, mustChangePassword: false }) as never;

describe("InternalStatusSection", () => {
  it("keeps the platform-wide component checks (counts of every customer's servers) for the platform's administrators", async () => {
    getPublicStatusMock.mockClear();
    await InternalStatusSection({ session: session(["admin"], null) });
    expect(getPublicStatusMock).toHaveBeenCalledOnce();
  });

  it("gives a customer account its own uptime but not those counts", async () => {
    getPublicStatusMock.mockClear();
    getUptimeMock.mockClear();
    const element = await InternalStatusSection({ session: session(["operator"], "team_1") });
    expect(getPublicStatusMock).not.toHaveBeenCalled();
    expect(getUptimeMock).toHaveBeenCalledWith({ session: expect.objectContaining({ currentTeamId: "team_1" }) });
    expect(JSON.stringify(element)).not.toContain("statusPage.overallLabel");
  });

  it("[U5-23] names the customer and how many of its servers the uptime history covers", async () => {
    getUptimeMock.mockResolvedValueOnce({ servers: [{ id: "s1", name: "结算主机" }, { id: "s2", name: "归档主机" }] });
    const html = renderToStaticMarkup(await InternalStatusSection({ session: session(["operator"], "team_1") }));
    expect(html).toContain("statusPage.uptime.title(customer=青禾科技, count=2)");
  });

  it("[U5-23] marks the component checks as the whole platform's and an administrator's history as every customer's", async () => {
    const html = renderToStaticMarkup(await InternalStatusSection({ session: session(["admin"], null) }));
    expect(html).toContain("common.scope.wholePlatform");
    expect(html).toContain("statusPage.uptime.title(customer=nav.allCustomers, count=0)");
  });
});
