import { createElement } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    user: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn() }, role: { findUnique: vi.fn() },
    revokedSession: { findUnique: vi.fn(), createMany: vi.fn() },
    apiToken: { count: vi.fn().mockResolvedValue(0) },
    setting: { findUnique: vi.fn(), findMany: vi.fn() },
  },
  jar: new Map<string, string>(), publish: vi.fn(), revoke: vi.fn(), audit: vi.fn(), checkSecret: vi.fn(),
}));
vi.mock("next/navigation", async original => ({ ...await original<typeof import("next/navigation")>(), useRouter: () => ({ refresh: vi.fn() }) }));
const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api }));
import { UserPermissionPanel } from "@/app/users/user-permission-panel";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  io.jar.clear(); io.jar.set("vps-locale", "en");
  io.db.setting.findUnique.mockResolvedValue(null);
  io.db.setting.findMany.mockResolvedValue([]);
  io.db.revokedSession.findUnique.mockResolvedValue(null);
  io.db.$queryRaw.mockImplementation(async (parts: TemplateStringsArray, inputs: string) => {
    if (!parts.join("?").includes('AS "roleKeys"')) return [];
    const row = (await io.db.user.findUnique()) as { roles: Array<{ role: { key: string } }> } | null;
    if (!row) return [];
    return Promise.all((JSON.parse(inputs) as [string, string | null, string][]).map(async ([, selectedTeamId, sid]) => ({ ...row,
      roleKeys: row.roles.map(({ role }) => role.key), selectedTeamId, memberTeamId: null, identityPermissions: null,
      revoked: !!await io.db.revokedSession.findUnique({ where: { sid } }) })));
  });
  io.db.role.findUnique.mockResolvedValue({ id: "admin-role" });
  io.audit.mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("S1-P1-1: permission edits on inactive memberships", () => {
  it.each([false, true])("omits an untouched account, requiring an explicit customer and template (archived=%s)", async archived => {
    const view = { version: "v1", user: { id: "user", username: "alice", accountType: "customer", displayName: null,
      teamId: null, identityTemplateId: null, effectivePermissions: [], serverAccess: [], storageAccess: [],
      inactiveMembership: archived ? { kind: "archived", teamId: "old", name: "Former", identityTemplateId: "old-template" } : { kind: "unassigned" } },
      customers: [{ id: "new", name: "First live customer" }], identityTemplates: [{ id: "viewer", name: "First template", permissions: [], isBuiltin: false }],
      servers: [], storageNodes: [], nextCursor: { servers: null, storageNodes: null, identityTemplates: null } };
    api.get.mockResolvedValue(view);
    api.patch.mockReset().mockResolvedValue({ version: "v2" });
    renderWithI18n(createElement(UserPermissionPanel, { userId: "user", username: "alice", onClose: vi.fn(), onSaved: vi.fn() }), { locale: "en" });
    const customer = await screen.findByRole("combobox", { name: "Customer" });
    const template = screen.getByRole("combobox", { name: "Identity template" });
    expect(customer).toHaveDisplayValue(archived ? "Former (deleted)" : "No customer");
    expect(template).toBeDisabled();
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    await waitFor(() => expect(api.patch).toHaveBeenCalledOnce());
    expect(api.patch).toHaveBeenCalledWith("/api/users/permissions", { userId: "user", version: "v1" });
    fireEvent.change(customer, { target: { value: "new" } });
    expect(save).toBeDisabled();
    expect(template).toHaveValue("");
    fireEvent.change(template, { target: { value: "viewer" } }); fireEvent.click(save);
    await waitFor(() => expect(api.patch).toHaveBeenNthCalledWith(2, "/api/users/permissions", expect.objectContaining({
      account: { type: "customer", teamId: "new", identityTemplateId: "viewer" },
    })));
  });
});
