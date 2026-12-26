// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { invalidateSettingCaches } from "@/lib/settings/cache-invalidation";
import { POST } from "../route";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  servers: vi.fn(async () => []),
  policies: vi.fn(),
}));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.authorize }));
vi.mock("@/lib/db", () => ({
  prisma: {
    server: { findMany: mocks.servers },
    setting: { findMany: mocks.policies },
    approvalPolicyOverride: { findMany: async () => [] },
  },
}));

const policy = { key: "command.approvalPolicy", value: "never" };
beforeEach(() => {
  vi.clearAllMocks();
  invalidateSettingCaches([policy]);
  mocks.authorize.mockResolvedValue({ session: { userId: "owner", roles: ["admin"], currentTeamId: "customer" } });
  mocks.policies.mockResolvedValue([policy]);
});

function preview(serverIds: string[] = []) {
  return POST(new Request("http://local/api/commands/preview", {
    method: "POST", headers: { cookie: "vps-locale=en" }, body: JSON.stringify({ command: "uptime", serverIds }),
  }));
}

it("checks creation permission and target access before reading approval policies", async () => {
  mocks.authorize.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await preview(["missing"])).status).toBe(403);
  expect(mocks.authorize).toHaveBeenCalledWith("command:create");
  expect(mocks.servers).not.toHaveBeenCalled();
  expect((await preview(["missing"])).status).toBe(400);
  expect(mocks.servers).toHaveBeenCalledOnce();
  expect(mocks.policies).not.toHaveBeenCalled();
});

it("updates the preview after a committed policy change", async () => {
  expect(await (await preview()).json()).toMatchObject({
    preview: { origin: "USER_UI", requiresApproval: false, effectivePolicy: "never", canBypassApproval: true },
  });
  const changed = { ...policy, value: "always" };
  mocks.policies.mockResolvedValue([changed]);
  invalidateSettingCaches([changed]);
  expect(await (await preview()).json()).toMatchObject({
    preview: { requiresApproval: true, effectivePolicy: "always", canBypassApproval: false },
  });
});
