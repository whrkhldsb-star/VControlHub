/**
 * TR-018: API 回归测试基线 - status route
 *
 * /api/status 公开状态页基础。覆盖：返回值结构 + dynamic 标志。
 */
import { describe, expect, it, vi } from "vitest";

const getPublicStatusMock = vi.fn();
const getPublicStatusSummaryMock = vi.fn();
const getApiSessionMock = vi.fn();
vi.mock("@/lib/public-status/platform", () => ({
  getPublicStatus: getPublicStatusMock,
  getPublicStatusSummary: getPublicStatusSummaryMock,
}));
vi.mock("@/lib/auth/api-session", () => ({
  getApiSession: getApiSessionMock,

  isSessionPayload: (value: unknown) => Boolean(value),
}));

const route = await import("../route");

describe("GET /api/status", () => {
  it("未登录时返 summary（仅 overall + generatedAt + service，隐藏 checks 详情）", async () => {
    getApiSessionMock.mockResolvedValueOnce(null);
    const summaryPayload = {
      generatedAt: "2026-06-12T00:00:00.000Z",
      service: "vcontrolhub",
      summary: { overall: "warning" },
    };
    getPublicStatusSummaryMock.mockResolvedValueOnce(summaryPayload);
    const res = await route.GET(new Request("http://localhost/api/status"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(summaryPayload);
    expect(body).not.toHaveProperty("checks");
    // Monitors poll this to learn about an outage: a shared cache may hold it for seconds (45 at most), not minutes.
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=15, stale-while-revalidate=30");
  });

  it("a customer account gets the summary, not the platform-wide component counts", async () => {
    // The detail counts every customer's servers and storage nodes ("5 VPS enabled"): for the platform's administrators.
    getApiSessionMock.mockResolvedValueOnce({ userId: "u2", roles: ["operator"], currentTeamId: "team_1" });
    getPublicStatusSummaryMock.mockResolvedValueOnce({ generatedAt: "2026-06-12T00:00:00.000Z", service: "vcontrolhub", summary: { overall: "healthy" } });
    getPublicStatusMock.mockClear();
    const res = await route.GET(new Request("http://localhost/api/status"));
    expect(await res.json()).not.toHaveProperty("checks");
    expect(getPublicStatusMock).not.toHaveBeenCalled();
  });

  it("已登录时返完整 status（含 checks）", async () => {
    getApiSessionMock.mockResolvedValueOnce({ userId: "u1", roles: ["admin"], currentTeamId: null });
    const fullPayload = {
      generatedAt: "2026-06-12T00:00:00.000Z",
      service: "vcontrolhub",
      summary: { overall: "warning", total: 3, healthy: 2, warning: 1, critical: 0 },
      checks: [
        { id: "database", label: "数据库", status: "healthy", message: "可用" },
        { id: "servers", label: "VPS 管理", status: "healthy", message: "已启用 5 台 VPS" },
        { id: "storage", label: "云盘服务", status: "warning", message: "已配置 6 个存储节点" },
      ],
    };
    getPublicStatusMock.mockResolvedValueOnce(fullPayload);
    const res = await route.GET(new Request("http://localhost/api/status"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(fullPayload);
    expect(body.checks).toHaveLength(3);
    // The signed-in variant depends on who asks: the browser must not keep it for the next user.
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("propagates service errors as 500", async () => {
    getApiSessionMock.mockResolvedValueOnce(null);
    getPublicStatusSummaryMock.mockRejectedValueOnce(new Error("db down"));
    const req = new Request("http://localhost/api/status");
    const res = await route.GET(req);
    expect(res.status).toBe(500);
  });
});
