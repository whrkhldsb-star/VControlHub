import { describe, expect, it } from "vitest";
import {
  BUILTIN_IDENTITY_TEMPLATES,
  CUSTOMER_PERMISSIONS,
  identityTemplateName,
  normalizeIdentityPermissions,
  PLATFORM_ONLY_PERMISSIONS,
  accountAccess,
  customerPermissions,
} from "../identity-templates";
import { ALL_PERMISSIONS } from "../rbac";

describe("identity templates", () => {
  it("never lets a template carry a platform-only permission", () => {
    for (const permission of PLATFORM_ONLY_PERMISSIONS) expect(CUSTOMER_PERMISSIONS).not.toContain(permission);
    for (const template of BUILTIN_IDENTITY_TEMPLATES) {
      for (const permission of template.permissions) expect(PLATFORM_ONLY_PERMISSIONS.has(permission)).toBe(false);
    }
    expect(normalizeIdentityPermissions(["user:manage", "server:read", "made:up"])).toEqual(["server:read"]);
  });

  it("drops platform AI operations from legacy customer templates", () => {
    expect(normalizeIdentityPermissions(["ai:ops:read", "ai:ops:manage", "ai:ops:autonomous", "ai:chat"])).toEqual(["ai:chat"]);
    expect(customerPermissions(["ai:ops:read", "ai:chat"])).not.toContain("ai:ops:read");
  });

  it("gives an administrator every permission in the customer it selected, whatever its membership", () => {
    const membership = { teamId: "member", templatePermissions: ["server:read"] };
    expect(accountAccess({ roleKeys: ["admin"], liveMembership: membership, liveSelectedTeamId: "selected" }))
      .toEqual({ roles: ["admin"], currentTeamId: "selected", permissions: ALL_PERMISSIONS });
  });

  it("gives a customer account exactly its template plus reading its customer, whatever old role keys it holds", () => {
    const access = accountAccess({ roleKeys: ["operator"], liveMembership: { teamId: "member", templatePermissions: ["server:ssh"] }, liveSelectedTeamId: "selected" });
    expect(access).toMatchObject({ roles: [], currentTeamId: "member" });
    expect(access.permissions.sort()).toEqual(["server:ssh", "team:read", "user:read"]);
  });

  it("leaves an account without a live customer able to read only its own profile", () => {
    expect(accountAccess({ roleKeys: [], liveMembership: null, liveSelectedTeamId: "selected" }))
      .toEqual({ roles: [], currentTeamId: null, permissions: ["user:read"] });
  });

  it("names built-in templates in the viewer's language and custom ones as typed", () => {
    const t = (key: string) => `t(${key})`;
    expect(identityTemplateName({ id: "identity:operator", name: "客户运维", isBuiltin: true }, t)).toBe("t(identityTemplate.operator.name)");
    expect(identityTemplateName({ id: "custom_1", name: "夜班", isBuiltin: false }, t)).toBe("夜班");
  });
});
