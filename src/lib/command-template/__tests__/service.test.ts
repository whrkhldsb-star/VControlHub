vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    commandTemplate: {
      count: vi.fn(),
      create: vi.fn(),
      createMany: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    deploymentRun: { count: vi.fn(async () => 0) },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));

const service = await import("../service");

const liveTemplates = { OR: [{ isBuiltin: true }, { team: { isNot: { deletedAt: { not: null } } } }] };
const PLATFORM = { userId: "platform", roles: ["admin" as const], currentTeamId: null };

describe("command template service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (work) => work(mockPrisma));
    mockPrisma.commandTemplate.count.mockResolvedValue(1);
    mockPrisma.commandTemplate.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandTemplate.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.commandTemplate.findUniqueOrThrow.mockResolvedValue({ id: "user_1" });
  });

  it("scopes non-admin template reads to builtins and the current team", () => {
    expect(
      service.commandTemplateScopeWhere({
        userId: "u1",
        roles: ["operator"],
        currentTeamId: "team_1",
      }),
    ).toEqual({ OR: [{ isBuiltin: true }, { teamId: "team_1", team: { deletedAt: null } }] });
    expect(
      service.commandTemplateScopeWhere({
        userId: "u1",
        roles: ["operator"],
        currentTeamId: null,
      }),
    ).toEqual({ isBuiltin: true });
  });

  it("uses the team-scoped lookup for API mutations", async () => {
    mockPrisma.commandTemplate.findFirst.mockResolvedValueOnce({
      id: "user_1",
      isBuiltin: false,
      command: "echo hi",
      rollbackCommand: null,
      createdById: "u1",
    });
    mockPrisma.commandTemplate.update.mockResolvedValue({ id: "user_1" });
    const session = {
      userId: "u1",
      roles: ["operator"] as Array<"operator">,
      currentTeamId: "team_1",
    };

    await service.updateTemplate(
      "user_1",
      { name: "Renamed" },
      { userId: "u1" },
      session,
    );

    expect(mockPrisma.commandTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: "user_1", OR: [{ isBuiltin: true }, { teamId: "team_1", team: { deletedAt: null } }] },
      select: expect.any(Object),
    });
  });

  it("bounds command template list hydration while preserving built-in ordering", async () => {
    mockPrisma.commandTemplate.findMany.mockResolvedValue([]);

    await service.listTemplates(200, PLATFORM);

    expect(mockPrisma.commandTemplate.findMany).toHaveBeenCalledWith({
      where: liveTemplates,
      // The id settles equal names: a page of the list ends where the next one starts (S5-5).
      orderBy: [{ isBuiltin: "desc" }, { name: "asc" }, { id: "asc" }],
      take: 200,
      include: { creator: { select: { username: true, displayName: true } } },
    });
  });

  it("seeds built-in templates via a single createMany call (TR-040)", async () => {
    mockPrisma.commandTemplate.count.mockResolvedValueOnce(0);
    mockPrisma.commandTemplate.createMany.mockResolvedValueOnce({ count: 12 });

    await service.seedBuiltinTemplates();

    expect(mockPrisma.commandTemplate.count).toHaveBeenCalledWith({
      where: { isBuiltin: true },
    });
    expect(mockPrisma.commandTemplate.createMany).toHaveBeenCalledTimes(1);
    // Ensure none of the 12 built-ins are still routed through `create`,
    // which would re-introduce the O(N) sequential round-trip pattern.
    expect(mockPrisma.commandTemplate.create).not.toHaveBeenCalled();
    const args = mockPrisma.commandTemplate.createMany.mock.calls[0]?.[0] as
      | {
          data: Array<{ isBuiltin: boolean; name: string }>;
        }
      | undefined;
    expect(args).toBeDefined();
    expect(Array.isArray(args?.data)).toBe(true);
    expect(args?.data.length ?? 0).toBeGreaterThanOrEqual(12);
    expect(args?.data.every((row) => row.isBuiltin === true) ?? false).toBe(
      true,
    );
  });

  it("skips seeding when built-in templates already exist", async () => {
    mockPrisma.commandTemplate.count.mockResolvedValueOnce(service.BUILTIN_TEMPLATES.length);

    await service.seedBuiltinTemplates();

    expect(mockPrisma.commandTemplate.createMany).not.toHaveBeenCalled();
    expect(mockPrisma.commandTemplate.create).not.toHaveBeenCalled();
  });

  it("refuses to update or delete built-in templates", async () => {
    mockPrisma.commandTemplate.findFirst.mockResolvedValue({
      id: "builtin_1",
      isBuiltin: true,
      command: "systemctl restart nginx",
      rollbackCommand: null,
      name: "Nginx Restart",
      tags: ["web"],
      variables: [],
      createdById: null,
    });

    await expect(
      service.updateTemplate(
        "builtin_1",
        { name: "Hijacked" },
        { userId: "u1" },
        PLATFORM,
      ),
    ).rejects.toThrow("内置命令模板不可修改");
    expect(mockPrisma.commandTemplate.update).not.toHaveBeenCalled();

    await expect(
      service.deleteTemplate("builtin_1", { userId: "u1" }, PLATFORM),
    ).rejects.toThrow("内置命令模板不可删除");
    expect(mockPrisma.commandTemplate.delete).not.toHaveBeenCalled();
  });

  it("updates and deletes non-builtin templates owned by the actor", async () => {
    mockPrisma.commandTemplate.findFirst
      .mockResolvedValueOnce({
        id: "user_1",
        isBuiltin: false,
        command: "echo hi",
        rollbackCommand: null,
        createdById: "u1",
      })
      .mockResolvedValueOnce({
        id: "user_1",
        name: "User tmpl",
        isBuiltin: false,
        tags: [],
        variables: [],
        createdById: "u1",
      });
    mockPrisma.commandTemplate.findUniqueOrThrow.mockResolvedValue({
      id: "user_1",
      name: "Renamed",
    });

    await service.updateTemplate(
      "user_1",
      { name: "Renamed" },
      { userId: "u1" },
      PLATFORM,
    );
    expect(mockPrisma.commandTemplate.updateMany).toHaveBeenCalledWith({
      where: { id: "user_1", ...liveTemplates },
      data: { name: "Renamed" },
    });

    await service.deleteTemplate("user_1", { userId: "u1" }, PLATFORM);
    expect(mockPrisma.commandTemplate.deleteMany).toHaveBeenCalledWith({
      where: { id: "user_1", ...liveTemplates },
    });
  });

  it("refuses to delete a template that has deployment runs, which would cascade", async () => {
    // The runs (and their rollbacks) went with the template: history gone,
    // and no snapshot left to roll the last deployment back from.
    mockPrisma.commandTemplate.findFirst.mockResolvedValue({ id: "user_1", isBuiltin: false, createdById: "u1", name: "Deploy", tags: [], variables: [] });
    mockPrisma.deploymentRun.count.mockResolvedValueOnce(2);

    await expect(service.deleteTemplate("user_1", { userId: "u1" }, PLATFORM)).rejects.toThrow(/2/);
    expect(mockPrisma.commandTemplate.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects update/delete of another user's template without canManageAll", async () => {
    mockPrisma.commandTemplate.findFirst.mockResolvedValue({
      id: "user_2",
      isBuiltin: false,
      command: "echo secret",
      rollbackCommand: null,
      createdById: "owner-other",
      name: "Other",
      tags: [],
      variables: [],
    });

    await expect(
      service.updateTemplate("user_2", { name: "Hijack" }, { userId: "u1" }, PLATFORM),
    ).rejects.toThrow(/无权|No permission/);
    expect(mockPrisma.commandTemplate.update).not.toHaveBeenCalled();

    await expect(
      service.deleteTemplate("user_2", { userId: "u1" }, PLATFORM),
    ).rejects.toThrow(/无权|No permission/);
    expect(mockPrisma.commandTemplate.delete).not.toHaveBeenCalled();
  });

  it("allows managers to mutate another user's template", async () => {
    mockPrisma.commandTemplate.findFirst.mockResolvedValue({
      id: "user_2",
      isBuiltin: false,
      command: "echo secret",
      rollbackCommand: null,
      createdById: "owner-other",
    });
    mockPrisma.commandTemplate.findUniqueOrThrow.mockResolvedValue({
      id: "user_2",
      name: "Managed",
    });

    await service.updateTemplate(
      "user_2",
      { name: "Managed" },
      { userId: "admin", canManageAll: true },
      PLATFORM,
    );
    expect(mockPrisma.commandTemplate.updateMany).toHaveBeenCalled();
  });

  it("blocks mutation of legacy null-owner templates for non-managers", async () => {
    mockPrisma.commandTemplate.findFirst.mockResolvedValue({
      id: "legacy_1",
      isBuiltin: false,
      command: "echo legacy",
      rollbackCommand: null,
      createdById: null,
    });
    await expect(
      service.updateTemplate("legacy_1", { name: "x" }, { userId: "u1" }, PLATFORM),
    ).rejects.toThrow(/无权|No permission/);
  });
});

describe("renderCommand", () => {
  it("substitutes in one pass: a value that looks like a placeholder stays literal", () => {
    // Sequential replaces re-expanded "{{b}}" inside a's value.
    expect(service.renderCommand("echo {{a}} {{b}}", { a: "{{b}}", b: "x" })).toBe("echo {{b}} x");
  });

  it("leaves unknown placeholders and inherited names alone", () => {
    expect(service.renderCommand("{{missing}} {{toString}}", {})).toBe("{{missing}} {{toString}}");
  });

  it("does not interpret $ patterns in values", () => {
    expect(service.renderCommand("echo {{v}}", { v: "$& $1 $$" })).toBe("echo $& $1 $$");
  });
});
