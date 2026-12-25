import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  csrfFetch: vi.fn(),
  push: vi.fn(),
  verifyPassword: vi.fn(),
  bindingCheck: vi.fn(),
  prisma: {
    $transaction: vi.fn(),
    auditLog: { findMany: vi.fn(), count: vi.fn(), groupBy: vi.fn() },
    commandTemplate: { count: vi.fn(), findMany: vi.fn(), createMany: vi.fn() },
    commandRequest: { findMany: vi.fn() },
    user: { findUnique: vi.fn() },
    setting: { findMany: vi.fn(), findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/dashboard",
}));
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  assertSessionCredentialBinding: mocks.bindingCheck,
}));
import { canMutateTemplate, serializeTemplateForViewer, templateActorFor } from "@/lib/command-template/visibility";
import { listTemplatePage, renderCommand as serviceRenderCommand } from "@/lib/command-template/service";
import { renderCommand } from "@/lib/command-template/render";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

describe("S5-P2-2: templates say when a command is withheld and who may change them", () => {
  const row = {
    id: "tpl_1", name: "Deploy", description: null, command: "deploy {{env}}", rollbackCommand: "rollback {{env}}",
    variables: ["env"], tags: [], isBuiltin: false, createdById: "author", createdAt: new Date("2026-01-01T00:00:00Z"), creator: null,
  };
  const operator = { userId: "reader", roles: ["operator" as const], permissions: ["command:read" as const, "command:create" as const] };

  it("blanks another author's command for a reader who approves no commands, and says so", () => {
    const view = serializeTemplateForViewer(row, operator);
    expect(view).toMatchObject({ command: "", rollbackCommand: null, bodyHidden: true, canEdit: false });
    const author = serializeTemplateForViewer(row, { ...operator, userId: "author" });
    expect(author).toMatchObject({ command: "deploy {{env}}", bodyHidden: false, canEdit: true });
    // A command approver reads it; a customer administrator (deploy:manage + command:approve) may also change it.
    const approver = serializeTemplateForViewer(row, { ...operator, permissions: [...operator.permissions, "command:approve", "deploy:manage"] });
    expect(approver).toMatchObject({ bodyHidden: false, canEdit: true });
    // Without command:create nothing is changed, whatever the authorship.
    expect(serializeTemplateForViewer(row, { userId: "author", roles: [], permissions: ["command:read"] }).canEdit).toBe(false);
    expect(serializeTemplateForViewer({ ...row, isBuiltin: true }, { ...operator, permissions: [...operator.permissions, "command:approve", "deploy:manage"] })).toMatchObject({ canEdit: false, bodyHidden: false });
  });

  it("uses one rule for the list and for the service's refusal", () => {
    expect(canMutateTemplate({ isBuiltin: false, createdById: "a" }, { userId: "a" })).toBe(true);
    expect(canMutateTemplate({ isBuiltin: false, createdById: "a" }, { userId: "b" })).toBe(false);
    expect(canMutateTemplate({ isBuiltin: false, createdById: null }, { userId: "b" })).toBe(false);
    expect(canMutateTemplate({ isBuiltin: false, createdById: null }, { userId: "b", canManageAll: true })).toBe(true);
    expect(canMutateTemplate({ isBuiltin: true, createdById: "a" }, { userId: "a", canManageAll: true })).toBe(false);
    expect(templateActorFor({ userId: "x", roles: [], permissions: ["deploy:manage"] }).canManageAll).toBe(false);
  });

  it("says when the list stops at its limit", async () => {
    mocks.prisma.commandTemplate.count.mockResolvedValue(10_000);
    mocks.prisma.commandTemplate.findMany.mockResolvedValue(Array.from({ length: 4 }, (_, i) => ({ ...row, id: `t${i}` })));
    const page = await listTemplatePage({ userId: "u", roles: ["admin"], currentTeamId: null }, 3);
    expect(page).toMatchObject({ truncated: true, limit: 3 });
    expect(page.rows).toHaveLength(3);
    expect(mocks.prisma.commandTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 4 }));
    mocks.prisma.commandTemplate.findMany.mockResolvedValue([row]);
    expect((await listTemplatePage({ userId: "u", roles: ["admin"], currentTeamId: null }, 3)).truncated).toBe(false);
    // The deploy preview renders with the same function the service runs.
    expect(serviceRenderCommand).toBe(renderCommand);
  });
});
