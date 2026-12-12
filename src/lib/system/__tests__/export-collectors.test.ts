/** @vitest-environment node */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { exportFileSchema } from "../config-schema";

/**
 * Collector-level behaviour the service-level export test cannot see: the
 * paging loop that reads a whole table, and the per-table tenant filters that
 * decide what a team-scoped export is allowed to contain.
 */

const models = [
  "permission",
  "role",
  "rolePermission",
  "user",
  "userRole",
  "teamMember",
  "sshKey",
  "server",
  "storageNode",
  "userStorageAccess",
  "commandTemplate",
  "quickService",
  "playbook",
  "alertRule",
  "setting",
  "aiProvider",
  "announcement",
  "snippet",
] as const;

const prismaMock = vi.hoisted(() => ({ value: {} as Record<string, { findMany: ReturnType<typeof vi.fn> }> }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock.value }));

for (const name of models) {
  prismaMock.value[name] = { findMany: vi.fn().mockResolvedValue([]) };
}

const {
  exportPermissions,
  exportServers,
  exportUserStorageAccess,
  exportUserRoles,
  exportSnippets,
  exportSettings,
  exportAiProviders,
  exportAnnouncements,
  exportQuickServices,
  exportCommandTemplates,
  exportStorageNodes,
  exportAlertRules,
  exportPlaybooks,
} = await import("../export-collectors");

function model(name: (typeof models)[number]) {
  const m = prismaMock.value[name];
  if (!m) throw new Error(`no mock for ${name}`);
  return m;
}

beforeEach(() => {
  for (const name of models) model(name).findMany.mockReset().mockResolvedValue([]);
});

it.each(["standard", "full"] as const)("strips the internal parked cron revision from %s exports", async mode => {
  const expression = "0 1 * * *";
  model("playbook").findMany.mockResolvedValueOnce([{ id: "p", name: "scheduled", triggerType: "cron", triggerConfig: { expression, parkedCronExpression: expression }, steps: [], createdAt: new Date() }]);
  const [row] = await exportPlaybooks(mode, "global", null);
  expect(row?.triggerConfig).toEqual({ expression });
});

it("gives locally seeded command templates the same catalog identity on independent instances", async () => {
  const builtin = { name: "Inspect", isBuiltin: true, createdAt: new Date() };
  for (const id of ["first-seed-id", "second-seed-id"]) {
    model("commandTemplate").findMany.mockResolvedValueOnce([{ id, ...builtin }, { ...builtin, id: "custom", isBuiltin: false }]);
    expect((await exportCommandTemplates("global", null)).map((row) => row.id)).toEqual(["builtin:Inspect", "custom"]);
  }
});

describe("readAllPages", () => {
  it("stops after one page when the table is smaller than the page size", async () => {
    model("permission").findMany.mockResolvedValueOnce([{ id: "p1", key: "a", name: "a", description: null }]);

    const rows = await exportPermissions();

    expect(rows).toHaveLength(1);
    expect(model("permission").findMany).toHaveBeenCalledTimes(1);
    expect(model("permission").findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 500, skip: 0 }),
    );
  });

  it("asks for a second page when the first one comes back exactly full", async () => {
    // The classic off-by-one: a table with exactly 500 rows is indistinguishable
    // from a truncated one, so the loop must probe once more.
    const full = Array.from({ length: 500 }, (_, i) => ({
      id: `p${i}`,
      key: `k${i}`,
      name: "n",
      description: null,
    }));
    model("permission").findMany
      .mockResolvedValueOnce(full)
      .mockResolvedValueOnce([{ id: "p500", key: "k500", name: "n", description: null }]);

    const rows = await exportPermissions();

    expect(rows).toHaveLength(501);
    expect(model("permission").findMany).toHaveBeenCalledTimes(2);
    expect(model("permission").findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ take: 500, skip: 1, cursor: { id: "p499" } }),
    );
  });

  it("returns everything it read across pages, in page order", async () => {
    const page = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `p${start + i}`,
        key: `k${start + i}`,
        name: "n",
        description: null,
      }));
    model("permission").findMany
      .mockResolvedValueOnce(page(0, 500))
      .mockResolvedValueOnce(page(500, 500))
      .mockResolvedValueOnce(page(1000, 3));

    const rows = await exportPermissions();

    expect(rows).toHaveLength(1003);
    expect(rows[0]?.id).toBe("p0");
    expect(rows[1002]?.id).toBe("p1002");
  });

  it("orders every paged query so the pages do not interleave", async () => {
    await exportStorageNodes("standard", "global", null);

    expect(model("storageNode").findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ name: "asc" }, { id: "asc" }] }),
    );
  });
});

it("exports only same-customer file-share bindings and resets their live health", async () => {
  const base = {
    teamId: "one", serverId: "stored", healthStatus: "HEALTHY", createdAt: new Date(), basePath: "/",
    webdavConfigEncrypted: "encrypted", agentFileShare: { server: { id: "paired", teamId: "one" } },
  };
  model("storageNode").findMany.mockResolvedValue([
    { ...base, id: "share", driver: "AGENT" },
    { ...base, id: "foreign", driver: "AGENT", teamId: "two" },
    { ...base, id: "ssh", driver: "SFTP" },
  ]);
  const rows = await exportStorageNodes("standard", "global", null);
  expect(rows).toMatchObject([
    { serverId: "paired", healthStatus: "UNKNOWN", webdavConfigEncrypted: null },
    { serverId: null, healthStatus: "UNKNOWN", webdavConfigEncrypted: null },
    { serverId: "stored", healthStatus: "HEALTHY", webdavConfigEncrypted: null },
  ]);
  expect((await exportStorageNodes("full", "global", null))[0]?.webdavConfigEncrypted).toBe("encrypted");
});

it("round-trips safe, large, and unset traffic quotas through the import schema", async () => {
  const server = {
    name: "server", host: "example.test", port: 22, username: "root", sshKeyId: null, description: null,
    tags: [], enabled: true, connectionType: "SSH_KEY", publicUrl: null, fileProxyPort: 0, osDialect: null,
    osInfo: null, createdAt: new Date(),
  };
  model("server").findMany.mockResolvedValueOnce([
    { ...server, id: "a", trafficQuotaBytes: BigInt(Number.MAX_SAFE_INTEGER) },
    { ...server, id: "b", trafficQuotaBytes: BigInt("9007199254740993") },
    { ...server, id: "c", trafficQuotaBytes: null },
  ]);
  const rows = await exportServers("standard", "global", null);
  const schema = exportFileSchema.shape.tables.shape.servers;
  expect(schema.parse(rows).map(row => row.trafficQuotaBytes)).toEqual([Number.MAX_SAFE_INTEGER, "9007199254740993", null]);
  expect(schema.safeParse([{ ...rows[0], trafficQuotaBytes: Number.MAX_SAFE_INTEGER + 1 }]).success).toBe(false);
});

describe("exportUserStorageAccess tenant scoping", () => {
  it("filters a team export by member as well as by node", async () => {
    // Node-only filtering would export other teams' users' grants: a team's
    // nodes, and every legacy teamId:null node, carry grants for outsiders.
    await exportUserStorageAccess("team", ["n1", "n2"], ["u1"]);

    expect(model("userStorageAccess").findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storageNodeId: { in: ["n1", "n2"] }, userId: { in: ["u1"] } },
      }),
    );
  });

  it("returns nothing without a node or without a member, rather than everything", async () => {
    expect(await exportUserStorageAccess("team", [], ["u1"])).toEqual([]);
    expect(await exportUserStorageAccess("team", ["n1"], [])).toEqual([]);
    expect(model("userStorageAccess").findMany).not.toHaveBeenCalled();
  });

  it("reads the whole table unfiltered on a global export", async () => {
    await exportUserStorageAccess("global", [], []);

    expect(model("userStorageAccess").findMany).toHaveBeenCalledWith(
      expect.not.objectContaining({ where: expect.anything() }),
    );
  });

  it("exports safe byte counts as numbers and preserves larger quotas as decimal strings", async () => {
    model("userStorageAccess").findMany.mockResolvedValueOnce([
      {
        id: "a1",
        userId: "u1",
        storageNodeId: "n1",
        pathPrefix: "/",
        canRead: true,
        canWrite: true,
        canDelete: false,
        quotaBytes: BigInt("10737418240"),
        maxFileBytes: BigInt("9007199254740993"),
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ]);

    const rows = await exportUserStorageAccess("global", [], []);

    expect(rows[0]?.quotaBytes).toBe(10737418240);
    expect(rows[0]?.maxFileBytes).toBe("9007199254740993");
    const schema = exportFileSchema.shape.tables.shape.userStorageAccess;
    expect(schema.safeParse(rows).success).toBe(true);
    expect(schema.safeParse([{ ...rows[0], quotaBytes: "10737418240" }]).success).toBe(true);
    expect(rows[0]?.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("team scope leaves platform-wide tables out entirely", () => {
  it("exports no settings, providers or announcements for a team", async () => {
    expect(await exportSettings("full", "team")).toEqual([]);
    expect(await exportAiProviders("full", "team")).toEqual([]);
    expect(await exportAnnouncements("team")).toEqual([]);

    expect(model("setting").findMany).not.toHaveBeenCalled();
    expect(model("aiProvider").findMany).not.toHaveBeenCalled();
    expect(model("announcement").findMany).not.toHaveBeenCalled();
  });

  it("exports nothing user-derived when the team has no members", async () => {
    expect(await exportUserRoles("team", [])).toEqual([]);
    expect(await exportSnippets("team", null)).toEqual([]);

    expect(model("userRole").findMany).not.toHaveBeenCalled();
    expect(model("snippet").findMany).not.toHaveBeenCalled();
  });

  it("exports a customer's snippets by the customer they were written in, not by today's members", async () => {
    await exportSnippets("team", "team_a");
    const prefix = `sn-team-${createHash("sha256").update("team_a").digest("hex")}-`;
    expect(model("snippet").findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { startsWith: prefix } },
    }));
    // Never selected by creator: a member moved in from another customer
    // brings none of that customer's private snippets along.
    expect(JSON.stringify(model("snippet").findMany.mock.calls)).not.toContain("createdBy");
  });

  it("exports only this team's remote services; hub-host services are platform-wide (A9-07)", async () => {
    await exportQuickServices("standard", "team", "team_a");

    expect(model("quickService").findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { server: { teamId: "team_a" } },
      }),
    );
  });

  it("excludes unassigned legacy rows from a team export of an owned table", async () => {
    await exportStorageNodes("standard", "team", "team_a");

    expect(model("storageNode").findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { teamId: "team_a" } }),
    );
  });
});

describe("alert rule webhooks", () => {
  // A webhook address usually carries its token; the standard export leaves it out like passwords and keys.
  it("keeps the address only in the full export", async () => {
    const rule = { id: "r1", name: "CPU", metric: "cpu", operator: "gt", threshold: 90, durationSeconds: 60, serverIds: [], notifyChannels: ["webhook"], playbookIds: [], webhookUrl: "https://hooks.example/T0K3N", cooldownMinutes: 5, silenceWindows: [], escalationMinutes: 30, onCallUserIds: [], enabled: true, teamId: null, createdAt: new Date("2026-01-01T00:00:00Z") };
    model("alertRule").findMany.mockResolvedValue([rule]);
    expect((await exportAlertRules("standard", "global", null))[0]).toMatchObject({ id: "r1", webhookUrl: null });
    model("alertRule").findMany.mockResolvedValue([rule]);
    expect((await exportAlertRules("full", "global", null))[0]).toMatchObject({ webhookUrl: "https://hooks.example/T0K3N" });
  });
});

describe("exportSettings internal runtime rows", () => {
  it("excludes internal runtime locks, grants, intents, bindings and receipts from global exports", async () => {
    model("setting").findMany.mockResolvedValueOnce([
      { key: "platform.name", value: "VControlHub" },
      { key: "backup.offsiteReceipt.rec1", value: "{}" },
      { key: "playbook.lock.pb1", value: "3" },
      { key: "alerts.platformChannels.rule1", value: "sha256:abc" },
      { key: "alerts.intent.hash.inc1", value: "1" },
      { key: "alerts.defaultRulesSeeded", value: "true" },
      { key: "alerts.defaultRulesSeeded:team_a", value: "true" },
      { key: "alerts.scan.cpu.hash", value: "{}" },
      { key: "ai.ops.providerBinding", value: "binding" },
      { key: "ai.ops.lastScheduledDay", value: "2026-11-22" },
      { key: "agent.install.srv1", value: "12345.hmac" },
      { key: "file-agent-write:srv1:job1", value: "{}" },
    ]);

    const exported = await exportSettings("full", "global");
    expect(exported).toEqual([{ key: "platform.name", value: "VControlHub" }]);
    expect(model("setting").findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          NOT: expect.arrayContaining([
            { key: { in: ["ai.ops.providerBinding", "ai.ops.lastScheduledDay"] } },
            { key: { startsWith: "backup.offsiteReceipt." } },
            { key: { startsWith: "playbook.lock." } },
            { key: { startsWith: "alerts.platformChannels." } },
            { key: { startsWith: "alerts.intent." } },
            { key: { startsWith: "alerts.defaultRulesSeeded" } },
            { key: { startsWith: "alerts.scan." } },
            { key: { startsWith: "agent.install." } },
            { key: { startsWith: "file-agent-write:" } },
          ]),
        },
      }),
    );
  });
});
