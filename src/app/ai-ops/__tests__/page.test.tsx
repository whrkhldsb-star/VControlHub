/**
 * Verifies that `/ai-ops` page delegates its read-permission check to
 * `requirePagePermission("ai:ops:read")` so a forbidden request bubbles up
 * as a `ForbiddenError` (which the root `error.tsx` translates into
 * `<PermissionDenied />`) instead of silently rendering an empty state.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "@/lib/errors";

const requirePagePermissionMock = vi.fn();
const sessionHasPermissionMock = vi.fn();
const listAiOpsLogsMock = vi.fn();
const summariseAiOpsMock = vi.fn();
const readAiOpsSettingsMock = vi.fn();
const aiProviderFindManyMock = vi.fn();
const aiProviderFindUniqueMock = vi.fn();
const loadBoundAiOpsProviderMock = vi.fn();

vi.mock("@/lib/auth/page-guard", () => ({
  requirePagePermission: requirePagePermissionMock,
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: sessionHasPermissionMock,
}));
vi.mock("@/lib/auth/require-session", () => ({
  requireSession: vi.fn(),
}));
vi.mock("@/lib/ai/ops/service", () => ({
  listAiOpsLogs: listAiOpsLogsMock,
  summariseAiOps: summariseAiOpsMock,
}));
vi.mock("@/lib/ai/ops/provider-binding", () => ({ loadBoundAiOpsProvider: loadBoundAiOpsProviderMock, readAiOpsSettings: readAiOpsSettingsMock }));
vi.mock("@/lib/db", () => ({
  prisma: { aiProvider: { findMany: aiProviderFindManyMock, findUnique: aiProviderFindUniqueMock } },
}));
// The RSC reads the locale cookie via `next/headers` which is not
// available outside a request scope (unit test env). Mock it with a
// deterministic value so the assertion can focus on the permission gate.
vi.mock("@/lib/i18n/translations", async () => {
  const actual = await vi.importActual<typeof import("@/lib/i18n/translations")>(
    "@/lib/i18n/translations",
  );
  return {
    ...actual,
    getServerLocale: async () => "zh" as const,
  };
});

describe("/ai-ops page permission gate", () => {
  beforeEach(() => {
    // P-NEW: mocks retain call state across tests within the same file.
    // Without this, the second test inherits `summariseAiOpsMock.mock.calls`
    // from the first test and `not.toHaveBeenCalled()` spuriously fails.
    requirePagePermissionMock.mockReset();
    sessionHasPermissionMock.mockReset();
    // Default: caller is a platform admin (holds team:manage), so the
    // cross-tenant AI-ops gate passes and tests can focus on their subject.
    sessionHasPermissionMock.mockReturnValue(true);
    listAiOpsLogsMock.mockReset();
    summariseAiOpsMock.mockReset();
    readAiOpsSettingsMock.mockReset();
    aiProviderFindManyMock.mockReset();
    aiProviderFindManyMock.mockResolvedValue([]);
    aiProviderFindUniqueMock.mockReset();
    aiProviderFindUniqueMock.mockResolvedValue(null);
  });

  it("calls requirePagePermission with the read permission before rendering", async () => {
    requirePagePermissionMock.mockResolvedValue({
      userId: "u1",
      roles: ["admin"],
    });
    summariseAiOpsMock.mockResolvedValue({
      total: 0,
      byStatus: {
        ok: 0,
        error: 0,
        warning: 0,
        skipped: 0,
        running: 0,
      },
      byMode: { recommendation: 0, autonomous: 0 },
      lastScanAt: null,
      lastErrorAt: null,
    });
    listAiOpsLogsMock.mockResolvedValue([]);
    readAiOpsSettingsMock.mockResolvedValue({ mode: "recommendation", providerId: "", binding: "" });

    const { default: AiOpsPage } = await import("../page");
    await AiOpsPage();

    expect(requirePagePermissionMock).toHaveBeenCalledTimes(1);
    expect(requirePagePermissionMock).toHaveBeenCalledWith("ai:ops:read", { redirectTo: "/ai-ops" });
  });

  it("hands the client the saved provider by name, whoever chose it, and says when it is gone", async () => {
    requirePagePermissionMock.mockResolvedValue({ userId: "u1", roles: ["admin"] });
    summariseAiOpsMock.mockResolvedValue({ total: 0, byStatus: { ok: 0, error: 0, warning: 0, skipped: 0, running: 0 }, byMode: { recommendation: 0, autonomous: 0 }, lastScanAt: null, lastErrorAt: null });
    listAiOpsLogsMock.mockResolvedValue([]);
    readAiOpsSettingsMock.mockResolvedValue({ mode: "recommendation", providerId: "prov-other", binding: "" });
    aiProviderFindUniqueMock.mockResolvedValue({ name: "Team Claude", defaultModel: "claude-y", enabled: true });
    loadBoundAiOpsProviderMock.mockResolvedValueOnce({ id: "prov-other" }).mockResolvedValue(null);
    const { default: AiOpsPage } = await import("../page");

    const client = (await AiOpsPage()).props.children;
    // Looked up by id alone: the options list holds only this administrator's own providers.
    expect(aiProviderFindUniqueMock).toHaveBeenCalledWith({ where: { id: "prov-other" }, select: { name: true, defaultModel: true, enabled: true } });
    expect(client.props.storedProvider).toEqual({ id: "prov-other", name: "Team Claude", defaultModel: "claude-y", available: true, approved: true });

    aiProviderFindUniqueMock.mockResolvedValue(null);
    expect((await AiOpsPage()).props.children.props.storedProvider).toEqual({ id: "prov-other", name: null, defaultModel: null, available: false, approved: false });

    readAiOpsSettingsMock.mockResolvedValue({ mode: "recommendation", providerId: "", binding: "" });
    expect((await AiOpsPage()).props.children.props.storedProvider).toBeNull();
  });

  it("blocks a custom role granted ai:ops:read but lacking team:manage", async () => {
    // AiOpsLog has no teamId, so the summary/logs are cross-tenant aggregates.
    // The API routes gate on assertAiOpsPlatformReader; the SSR page renders
    // the same data and must gate too, otherwise a mis-granted `ai:ops:read`
    // role reads other teams' fleet health straight off the server-rendered
    // page while the API says 403.
    requirePagePermissionMock.mockResolvedValue({
      userId: "u2",
      roles: ["custom-with-ai-ops-read"],
    });
    sessionHasPermissionMock.mockReturnValue(false);

    const { default: AiOpsPage } = await import("../page");
    await expect(AiOpsPage()).rejects.toBeInstanceOf(ForbiddenError);

    // The gate must run before any cross-tenant read.
    expect(summariseAiOpsMock).not.toHaveBeenCalled();
    expect(listAiOpsLogsMock).not.toHaveBeenCalled();
    expect(readAiOpsSettingsMock).not.toHaveBeenCalled();
  });

  it("lets ForbiddenError bubble up (no manual PermissionDenied render)", async () => {
    requirePagePermissionMock.mockRejectedValue(
      new ForbiddenError("缺少权限：ai:ops:read", { permission: "ai:ops:read" }),
    );

    const { default: AiOpsPage } = await import("../page");
    await expect(AiOpsPage()).rejects.toBeInstanceOf(ForbiddenError);

    // Downstream services must NOT be called when permission is denied.
    expect(summariseAiOpsMock).not.toHaveBeenCalled();
    expect(listAiOpsLogsMock).not.toHaveBeenCalled();
    expect(readAiOpsSettingsMock).not.toHaveBeenCalled();
  });
});
