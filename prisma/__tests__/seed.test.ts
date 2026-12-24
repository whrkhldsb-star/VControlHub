import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    role: {
      upsert: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      upsert: vi.fn(),
      updateMany: vi.fn(),
    },
    userRole: {
      upsert: vi.fn(),
    },
    server: {
      upsert: vi.fn(),
    },
    storageNode: {
      findFirst: vi.fn(),
      upsert: vi.fn(),
      updateMany: vi.fn(),
    },
    team: { findMany: vi.fn(), create: vi.fn(), findFirst: vi.fn() },
    identityTemplate: { upsert: vi.fn() },
    commandRequest: {
      upsert: vi.fn(),
    },
    $disconnect: vi.fn(),
    $queryRaw: vi.fn(async () => [{ id: "user_admin" }]),
    $transaction: vi.fn(async (operations: any): Promise<unknown> => typeof operations === "function" ? operations(mockPrisma) : Promise.all(operations)),
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/auth/bootstrap", () => ({
  ADMIN_BOOTSTRAP: { username: "admin", displayName: "Platform Admin" },
  getInitialAdminPassword: () => "bootstrap-password",
}));

vi.mock("@/lib/auth/password", () => ({
  hashPassword: vi.fn(async () => "hashed-bootstrap-password"),
}));

const OLD_ENV = { ...process.env };

async function loadSeedModule() {
  return import("../seed");
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...OLD_ENV };
  delete process.env.SEED_DEMO_DATA;
  delete process.env.DEMO_MODE;
  delete process.env.STORAGE_ROOT;

  mockPrisma.role.upsert.mockImplementation(async ({ where }: any) => ({ id: `role_${where.key}` }));
  mockPrisma.role.findUniqueOrThrow.mockResolvedValue({ id: "role_admin" });
  mockPrisma.user.findUnique.mockResolvedValue(null);
  mockPrisma.user.findUniqueOrThrow.mockResolvedValue({ id: "user_admin" });
  mockPrisma.user.upsert.mockResolvedValue({ id: "user_admin" });
  mockPrisma.userRole.upsert.mockResolvedValue({});
  mockPrisma.team.findMany.mockResolvedValue([]);
  mockPrisma.team.create.mockResolvedValue({ id: "team_default", slug: "default" });
  mockPrisma.team.findFirst.mockResolvedValue(null);
  mockPrisma.identityTemplate.upsert.mockResolvedValue({});
  mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.storageNode.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.server.upsert.mockResolvedValue({ id: "srv_demo" });
  mockPrisma.storageNode.findFirst.mockResolvedValue(null);
  mockPrisma.storageNode.upsert.mockResolvedValue({ id: "node_demo" });
  mockPrisma.commandRequest.upsert.mockResolvedValue({ id: "cmd_demo" });
});

afterEach(() => {
  process.env = OLD_ENV;
});

describe("prisma seed", () => {
  it("seeds only production baseline data by default", async () => {
    const { seedDatabase } = await loadSeedModule();

    await seedDatabase();

    expect(mockPrisma.role.upsert).toHaveBeenCalled();
    expect(mockPrisma.user.upsert).toHaveBeenCalled();
    // One customer for the platform's own resources, preselected for the admin.
    expect(mockPrisma.team.create).toHaveBeenCalledWith({ data: expect.objectContaining({ slug: "default" }) });
    expect(mockPrisma.user.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ currentTeamId: "team_default", roles: { create: { role: { connect: { key: "admin" } } } } }),
      update: {},
    }));
    // Built-in identity templates are kept in sync with the code definitions.
    expect(mockPrisma.identityTemplate.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "identity:viewer" },
    }));
    expect(mockPrisma.server.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.storageNode.upsert).toHaveBeenCalledWith({
      where: { id: "node_local_default" },
      update: {},
      create: expect.objectContaining({
        id: "node_local_default",
        name: "本机默认存储",
        driver: "LOCAL",
        isDefault: true,
        basePath: "storage/teams/team_default",
        serverId: null,
        host: null,
        port: null,
        username: null,
        publicBaseUrl: null,
        directAccessMode: "PROXY",
        directAccessExpiresSeconds: 300,
      }),
    });
    expect(mockPrisma.commandRequest.upsert).not.toHaveBeenCalled();
  });

  it("does not recreate the default customer the administrator deleted", async () => {
    // The deleted row keeps slug "default": creating it again failed the
    // seed (P2002), and with it every install and upgrade.
    mockPrisma.team.findMany.mockResolvedValue([]);
    mockPrisma.team.findFirst.mockResolvedValue({ id: "team_deleted" });
    const { seedDatabase } = await loadSeedModule();

    await seedDatabase();

    expect(mockPrisma.team.create).not.toHaveBeenCalled();
  });

  it("seeds demo servers, storage nodes, and commands only when explicitly enabled", async () => {
    process.env.SEED_DEMO_DATA = "true";
    const { seedDatabase } = await loadSeedModule();

    await seedDatabase();

    expect(mockPrisma.server.upsert).toHaveBeenCalled();
    expect(mockPrisma.storageNode.upsert).toHaveBeenCalled();
    expect(mockPrisma.commandRequest.upsert).toHaveBeenCalled();
  });

  it("does not take over the default flag from an existing storage node", async () => {
    mockPrisma.storageNode.findFirst.mockResolvedValue({ id: "node_existing_default" });
    const { seedDatabase } = await loadSeedModule();

    await seedDatabase();

    expect(mockPrisma.storageNode.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.not.objectContaining({ isDefault: expect.anything() }),
        create: expect.objectContaining({ isDefault: false }),
      }),
    );
  });

  it("leaves quarantined storage unassigned when only one customer remains active", async () => {
    mockPrisma.team.findMany.mockResolvedValue([{ id: "survivor", slug: "survivor" }]);
    const { seedDatabase } = await loadSeedModule();
    await seedDatabase();
    expect(mockPrisma.storageNode.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.storageNode.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: {}, create: expect.objectContaining({ teamId: "survivor", driver: "LOCAL" }),
    }));
  });

  it("refreshes the initial admin password while the account still requires first-login rotation", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: "user_admin",
      username: "admin", roles: [{ roleId: "admin" }], teamMembership: null, passwordHash: "old-hash",
      status: "PENDING_PASSWORD_RESET",
      mustChangePassword: true,
    });
    const { seedDatabase } = await loadSeedModule();

    await seedDatabase();

    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ passwordHash: "old-hash", status: "PENDING_PASSWORD_RESET", mustChangePassword: true }),
      data: expect.objectContaining({
        passwordHash: "hashed-bootstrap-password",
      }),
    }));
  });

  it("does not overwrite an active admin password on reseed", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: "user_admin",
      username: "admin", roles: [{ roleId: "admin" }], teamMembership: null, passwordHash: "old-hash",
      status: "ACTIVE",
      mustChangePassword: false,
    });
    const { seedDatabase } = await loadSeedModule();

    await seedDatabase();

    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.not.objectContaining({ passwordHash: expect.any(String) }),
    }));
  });
});
