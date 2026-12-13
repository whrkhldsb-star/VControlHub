/**
 * TR-042: 系统配置导出服务 — 脱敏测试
 *
 * 验证敏感字段在导出时被正确剥离：
 * - User.passwordHash → null
 * - SshKey.privateKey → null
 * - Server.password → null
 * - AiProvider.apiKey → null
 * - Setting sensitive keys → ""
 */
import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";

// Mock prisma
vi.mock("@/lib/db", () => ({
  prisma: {
    $executeRaw: vi.fn(),
    $transaction(callback: (client: unknown) => unknown) { return callback(this); },
    permission: { findMany: vi.fn().mockResolvedValue([]) },
    role: { findMany: vi.fn().mockResolvedValue([]) },
    rolePermission: { findMany: vi.fn().mockResolvedValue([]) },
    user: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "u1",
          username: "admin",
          displayName: "Admin",
          passwordHash: "$2b$12$SECRET_HASH",
          status: "ACTIVE",
          mustChangePassword: false,
          twoFactorEnabled: false,
          twoFactorSecret: "TOTP_SECRET",
          preferences: {},
          createdAt: new Date("2025-01-01"),
          updatedAt: new Date("2025-01-01"),
        },
      ]),
    },
    userRole: { findMany: vi.fn().mockResolvedValue([]) },
    teamMember: { findMany: vi.fn().mockResolvedValue([]) },
    team: { findMany: vi.fn().mockResolvedValue([]) },
    identityTemplate: { findMany: vi.fn().mockResolvedValue([]) },
    userServerAccess: { findMany: vi.fn().mockResolvedValue([]) },
    sshKey: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "k1",
          name: "test-key",
          fingerprint: "SHA256:abc",
          publicKey: "ssh-ed25519 AAAA test",
          privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET",
          description: "test key",
          createdAt: new Date("2025-01-01"),
          updatedAt: new Date("2025-01-01"),
        },
      ]),
    },
    server: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "s1",
          name: "test-server",
          host: "1.2.3.4",
          port: 22,
          username: "root",
          password: "SUPER_SECRET_PASSWORD",
          sshKeyId: null,
          description: "test",
          tags: ["prod"],
          enabled: true,
          connectionType: "SSH",
          publicUrl: null,
          fileProxyPort: null,
          osDialect: null,
          osInfo: null,
          createdAt: new Date("2025-01-01"),
          updatedAt: new Date("2025-01-01"),
        },
      ]),
    },
    storageNode: { findMany: vi.fn().mockResolvedValue([]) },
    userStorageAccess: { findMany: vi.fn().mockResolvedValue([]) },
    commandTemplate: { findMany: vi.fn().mockResolvedValue([]) },
    quickService: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "qs1",
          slug: "redis",
          name: "Redis",
          category: "db",
          icon: "redis",
          description: "cache",
          image: "redis:7",
          port: 6379,
          path: "/",
          internalPort: 6379,
          extraPortsJson: "[]",
          command: null,
          envJson: '{"REDIS_PASSWORD":"super-secret","API_TOKEN":"tok"}',
          volumesJson: '[{"host":"/data","container":"/data"}]',
          status: "RUNNING",
          createdAt: new Date("2025-01-01"),
          instanceKey: "hub-host",
          serverId: null,
        },
      ]),
    },
    playbook: { findMany: vi.fn().mockResolvedValue([]) },
    alertRule: { findMany: vi.fn().mockResolvedValue([]) },
    setting: {
      findMany: vi.fn().mockResolvedValue([
        { key: "platform.name", value: "VControlHub", createdAt: new Date("2025-01-01"), updatedAt: new Date("2025-01-01") },
        { key: "smtp.pass", value: "SMTP_SECRET", createdAt: new Date("2025-01-01"), updatedAt: new Date("2025-01-01") },
        { key: "telegram.botToken", value: "BOT_TOKEN_SECRET", createdAt: new Date("2025-01-01"), updatedAt: new Date("2025-01-01") },
        { key: "smtp.password", value: "LEGACY_SECRET", createdAt: new Date("2025-01-01"), updatedAt: new Date("2025-01-01") },
      ]),
    },
    aiProvider: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "ai1",
          name: "openai",
          provider: "openai",
          apiKey: "sk-SECRET_API_KEY",
          baseUrl: "https://api.openai.com/v1",
          defaultModel: "gpt-4",
          enabled: true,
          createdAt: new Date("2025-01-01"),
          updatedAt: new Date("2025-01-01"),
        },
      ]),
    },
    announcement: { findMany: vi.fn().mockResolvedValue([]) },
    snippet: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

import { buildExportFile, resolveExportAuthorization } from "@/lib/system/export-service";
import type { SessionPayload } from "@/lib/auth/session";

const ADMIN_SESSION: SessionPayload = {
  userId: "u_admin",
  username: "admin",
  roles: ["admin"],
  mustChangePassword: false,
  currentTeamId: null,
};

/** Platform-wide export: the only scope that sees every table. */
function globalExport(mode: "standard" | "full" = "standard") {
  return buildExportFile({
    sourceDomain: "test.example.com",
    mode,
    scope: "global",
    session: ADMIN_SESSION,
  });
}

describe("export-service sanitization", () => {
  it("collects the package in a read-only repeatable snapshot and forwards the webhook redaction mode", async () => {
    const { prisma } = await import("@/lib/db");
    const transaction = vi.spyOn(prisma, "$transaction");
    const row = { id: "hook", name: "Notify", steps: [{ id: "step", type: "call_webhook", config: {
      method: "POST", url: "https://private.example.test/fixture-url", headers: { Authorization: "fixture-header" }, body: "fixture-body",
    } }], createdAt: new Date() };
    try {
      vi.mocked(prisma.playbook.findMany).mockResolvedValueOnce([row] as never);
      const standard = await globalExport();
      expect(standard.tables.playbooks).toHaveLength(1);
      expect(JSON.stringify(standard.tables.playbooks)).not.toMatch(/private.example|fixture-(url|header|body)/);
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "RepeatableRead" }));
      expect(prisma.$executeRaw).toHaveBeenCalledWith(["SET TRANSACTION READ ONLY"]);
      vi.mocked(prisma.playbook.findMany).mockResolvedValueOnce([row] as never);
      expect((await globalExport("full")).tables.playbooks[0]?.steps).toEqual(row.steps);
    } finally { transaction.mockRestore(); }
  });

  it("should strip User.passwordHash and twoFactorSecret", async () => {
    const result = await globalExport();
    const user = result.tables.users[0]!;
    expect(user.passwordHash).toBeNull();
    expect(user.twoFactorSecret).toBeNull();
    expect(user.username).toBe("admin"); // non-sensitive preserved
  });

  it("should strip SshKey.privateKey", async () => {
    const result = await globalExport();
    const key = result.tables.sshKeys[0]!;
    expect(key.privateKey).toBeNull();
    expect(key.publicKey).toBe("ssh-ed25519 AAAA test"); // public key preserved
  });

  it("should strip Server.password", async () => {
    const result = await globalExport();
    const server = result.tables.servers[0]!;
    expect(server.password).toBeNull();
    expect(server.host).toBe("1.2.3.4"); // non-sensitive preserved
  });

  it("should strip AiProvider.apiKey", async () => {
    const result = await globalExport();
    const ai = result.tables.aiProviders[0]!;
    expect(ai.apiKey).toBeNull();
    expect(ai.name).toBe("openai"); // non-sensitive preserved
  });

  it("should clear sensitive Setting values", async () => {
    const result = await globalExport();
    const settings = result.tables.settings;
    const smtpPwd = settings.find((s) => s.key === "smtp.pass");
    const tgToken = settings.find((s) => s.key === "telegram.botToken");
    const platformName = settings.find((s) => s.key === "platform.name");

    expect(smtpPwd?.value).toBe("");
    expect(tgToken?.value).toBe("");
    expect(platformName?.value).toBe("VControlHub"); // non-sensitive preserved
    // A key outside the public registry is not exported at all, masked or not.
    expect(settings.map((s) => s.key)).not.toContain("smtp.password");
  });

  it("should redact QuickService envJson/volumesJson in standard mode", async () => {
    const result = await globalExport();
    const qs = result.tables.quickServices[0]!;
    expect(qs.envJson).toBe("{}");
    expect(qs.volumesJson).toBe("[]");
    expect(qs.slug).toBe("redis");
  });

  it("should keep QuickService envJson/volumesJson in full mode", async () => {
    const result = await globalExport("full");
    const qs = result.tables.quickServices[0]!;
    expect(qs.envJson).toContain("super-secret");
    expect(qs.volumesJson).toContain("/data");
  });

  it("should set correct schema version and metadata", async () => {
    const result = await globalExport();
    expect(result.schemaVersion).toBe(1);
    expect(result.exportedAt).toBeTruthy();
    expect(result.sourceDomain).toBe("test.example.com");
    expect(result.tables).toBeDefined();
  });
});

describe("export-service multi-tenant scope", () => {
  it("rejects an operator exporting a different team's records", () => {
    expect(() => resolveExportAuthorization({
      session: { userId: "u1", username: "operator", roles: ["operator"], currentTeamId: "team_a" } as never,
      mode: "standard",
      scope: "team",
      teamId: "team_b",
    })).toThrow();
  });

  it("team export queries snippets owned by the customer, never by today's member list", async () => {
    const { prisma } = await import("@/lib/db");
    vi.mocked(prisma.teamMember.findMany).mockResolvedValueOnce([
      { userId: "u1" },
      { userId: "u2" },
    ] as never);

    await buildExportFile({
      sourceDomain: "test.example.com",
      mode: "standard",
      scope: "team",
      teamId: "team_a",
      session: {
        userId: "u1",
        username: "operator",
        roles: ["operator"],
        currentTeamId: "team_a",
      } as never,
    });

    // The owning customer is recorded in the snippet's immutable id (see
    // snippet/service): a private snippet a transferred member wrote in
    // another customer is not this customer's.
    expect(prisma.snippet.findMany).toHaveBeenLastCalledWith({
      where: { id: { startsWith: `sn-team-${createHash("sha256").update("team_a").digest("hex")}-` } },
      orderBy: [{ title: "asc" }, { id: "asc" }],
      skip: 0,
      take: 500,
    });
  });

  it("team scope only loads members and team-scoped resources", async () => {
    const { prisma } = await import("@/lib/db");
    const session = {
      userId: "u1",
      username: "admin",
      roles: ["operator"] as const,
      currentTeamId: "team_a",
    };
    // operator non-admin cannot full/global — buildExportFile with options
    const result = await buildExportFile({
      sourceDomain: "test.example.com",
      mode: "standard",
      scope: "team",
      teamId: "team_a",
      session: session as never,
    });
    expect(result.exportScope).toBe("team");
    expect(result.exportTeamId).toBe("team_a");
    // settings empty on team scope
    expect(result.tables.settings).toEqual([]);
    expect(result.tables.aiProviders).toEqual([]);
    expect(prisma.teamMember.findMany).toHaveBeenCalled();
  });

  it("scopes storage grants to the team's own members, not just its nodes", async () => {
    const { prisma } = await import("@/lib/db");
    vi.mocked(prisma.teamMember.findMany).mockResolvedValueOnce([
      { userId: "u1" },
    ] as never);
    vi.mocked(prisma.storageNode.findMany).mockResolvedValueOnce([
      { id: "n1", name: "n", teamId: "team_a", createdAt: new Date("2025-01-01") },
    ] as never);

    await buildExportFile({
      sourceDomain: "test.example.com",
      mode: "standard",
      scope: "team",
      teamId: "team_a",
      session: {
        userId: "u1",
        username: "operator",
        roles: ["operator"],
        currentTeamId: "team_a",
      } as never,
    });

    // A team's nodes — and every legacy teamId:null node — also carry grants
    // belonging to users outside the team.
    expect(prisma.userStorageAccess.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storageNodeId: { in: ["n1"] }, userId: { in: ["u1"] } },
      }),
    );
  });

  it("rejects full mode for non-admin", async () => {
    await expect(
      buildExportFile({
        sourceDomain: "x",
        mode: "full",
        scope: "team",
        teamId: "team_a",
        session: {
          userId: "u1",
          username: "op",
          roles: ["operator"],
          currentTeamId: "team_a",
        } as never,
      }),
    ).rejects.toThrow(/platform admin|平台管理员/i);
  });
});
