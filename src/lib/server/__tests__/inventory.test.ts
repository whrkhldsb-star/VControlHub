// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { serverTeamWhere } from "@/lib/auth/team-scope";

const mocks = vi.hoisted(() => ({ raw: vi.fn(), projection: vi.fn(), targets: vi.fn(), findMany: vi.fn(), commandGroups: vi.fn().mockResolvedValue([]), transaction: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $transaction: mocks.transaction, $queryRaw: mocks.projection, server: { findMany: mocks.findMany }, commandTarget: { groupBy: mocks.commandGroups, findMany: mocks.targets } } }));
vi.mock("@/lib/storage/readable-scope", () => ({ getReadableStorageScope: vi.fn(async () => ({ nodesWithoutGrants: ["visible"], grantRules: [] })) }));
import { getServerInventory, normalizeInventoryQuery, windowsAgentHub } from "../inventory";

it("previews only the Windows installer origin and recognizes loopback hosts", () => {
  expect(windowsAgentHub("https://user:password@hub.example.org:8443/setup?token=secret"))
    .toEqual({ origin: "https://hub.example.org:8443", local: false });
  for (const host of ["localhost", "127.0.0.2", "[::1]"]) {
    expect(windowsAgentHub(`https://${host}`)?.local).toBe(true);
  }
  expect(windowsAgentHub(undefined)).toBeNull();
  expect(windowsAgentHub("invalid")).toBeNull();
});

const session = { userId: "user-a", roles: ["viewer"] as ["viewer"], currentTeamId: "team-a" };
describe("inventory operating-system filtering before pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The transaction client has no server delegate: relations are loaded
    // outside it (Prisma loads them in parallel on the transaction's single
    // connection otherwise, which pg warns about).
    mocks.transaction.mockImplementation(async (callback) => callback({ $queryRaw: mocks.raw }));
    mocks.findMany.mockResolvedValue([]);
    mocks.projection.mockResolvedValue([]);
  });
  it("normalizes only supported operating systems", () => {
    for (const operatingSystem of ["WINDOWS", "LINUX", "all"]) expect(normalizeInventoryQuery({ operatingSystem }).operatingSystem).toBe(operatingSystem);
    for (const operatingSystem of [undefined, "windows", "FREEBSD", ["WINDOWS"]]) expect(normalizeInventoryQuery({ operatingSystem }).operatingSystem).toBe("all");
  });
  it.each(["WINDOWS", "LINUX"])("binds %s in both matching count and paginated selection", async (operatingSystem) => {
    mocks.raw.mockResolvedValueOnce([{ total: 40, matching: 13, enabled: 30, storage: 0 }]).mockResolvedValueOnce([{ id: "last-matching-server" }]);
    await getServerInventory(session, { operatingSystem, page: 2, status: "enabled", mode: "DIRECT", query: "fixture" });
    const count = mocks.raw.mock.calls[0]![0] as Prisma.Sql;
    const selection = mocks.raw.mock.calls[1]![0] as Prisma.Sql;
    expect(count.sql).toMatch(/count\(\*\) FILTER \(WHERE [\s\S]*s\."operatingSystem"::text = \?\)::int AS matching/);
    expect(selection.sql).toMatch(/WHERE [\s\S]*s\."operatingSystem"::text = \?[\s\S]*ORDER BY[\s\S]*LIMIT \? OFFSET \?/);
    for (const sql of [count, selection]) expect(sql.values).toEqual(expect.arrayContaining([operatingSystem, "team-a", true, "DIRECT", "%fixture%"]));
    for (const sql of [count, selection]) {
      expect(sql.sql).toContain('user_server_access');
      expect(sql.sql).toContain('a."canRead" = true');
      expect(sql.values).toContain("user-a");
    }
    expect(selection.values.slice(-2)).toEqual([12, 12]);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: [serverTeamWhere(session), { id: { in: ["last-matching-server"] } }] } }));
  });
  it("locks platform-assigned servers for customer accounts and hides the customer name", async () => {
    mocks.raw.mockResolvedValueOnce([{ total: 2, matching: 2, enabled: 2, storage: 0 }]).mockResolvedValueOnce([{ id: "p" }, { id: "c" }]);
    mocks.findMany.mockResolvedValue([
      { id: "p", origin: "PLATFORM", teamName: "Acme" },
      { id: "c", origin: "CUSTOMER", teamName: "Acme" },
    ]);
    mocks.projection.mockResolvedValueOnce([{ id: "p" }, { id: "c" }]);
    const result = await getServerInventory(session);
    expect(result.servers).toEqual([
      expect.objectContaining({ id: "p", profileLocked: true, canTransfer: false, teamName: null }),
      expect.objectContaining({ id: "c", profileLocked: false, canTransfer: false, teamName: null }),
    ]);
  });

  it("counts the full command history for a reader and hides all command fields for other viewers", async () => {
    const row = { id: "s", teamId: "team-a", lastCommandSuccessAt: new Date(), lastCommandChannel: "SSH" };
    mocks.findMany.mockResolvedValue([row]);
    for (const allowed of [true, false]) {
      mocks.projection.mockResolvedValueOnce([{ id: "s", teamId: "team-a" }]);
      if (allowed) {
        mocks.projection.mockResolvedValueOnce([{ id: "t" }]);
        mocks.targets.mockResolvedValueOnce([{ id: "t", serverId: "s", status: "COMPLETED", commandRequest: { id: "command", title: "maintenance", teamId: "team-a" } }]);
      }
      mocks.raw.mockResolvedValueOnce([{ total: 1, matching: 1, enabled: 1, storage: 0 }]).mockResolvedValueOnce([{ id: "s" }]);
      if (allowed) mocks.commandGroups.mockResolvedValueOnce([
        { serverId: "s", status: "COMPLETED", _count: { _all: 9 } }, { serverId: "s", status: "PENDING_APPROVAL", _count: { _all: 4 } },
      ]);
      const { servers: [profile] } = await getServerInventory({ ...session, permissions: allowed ? ["command:read"] : ["server:read"] });
      expect(profile).toMatchObject({ targetCount: allowed ? 13 : 0, pendingCommandCount: allowed ? 4 : 0 });
      expect(profile!.latestCommands).toHaveLength(allowed ? 1 : 0);
      expect(Boolean(profile!.capabilities.command)).toBe(allowed);
    }
    expect(mocks.commandGroups).toHaveBeenCalledTimes(1);
    expect(mocks.targets).toHaveBeenCalledTimes(1);
  });
  it("removes denied bindings and redacts remote connection fields on readable drives", async () => {
    mocks.raw.mockResolvedValueOnce([{ total: 2, matching: 2, enabled: 2, storage: 1 }]).mockResolvedValueOnce([{ id: "p" }, { id: "q" }]);
    const node = { id: "visible", teamId: "team-a", host: "storage.example", port: 2022, username: "files", basePath: "/private", publicBaseUrl: "https://private.example" };
    mocks.projection.mockResolvedValueOnce([{ id: "p", teamId: "team-a" }, { id: "q", teamId: "team-a" }]);
    mocks.findMany.mockResolvedValue([
      { id: "p", teamId: "team-a", publicUrl: node.publicBaseUrl, fileProxyPort: 48163, storageNode: node, agentFileShares: [] },
      { id: "q", teamId: "team-a", publicUrl: node.publicBaseUrl, fileProxyPort: 48163, storageNode: { ...node, id: "denied" }, agentFileShares: [{ teamId: "team-a", node: { id: "denied", teamId: "team-a" } }] },
    ]);
    const { servers } = await getServerInventory(session);
    expect(servers[0]?.storageNode).toMatchObject({ id: "visible", host: null, port: null, username: null, basePath: "", publicBaseUrl: null });
    expect(servers[1]?.storageNode).toBeNull();
    expect(JSON.stringify(servers)).not.toMatch(/denied|private\.example|48163/);
  });

  it.each([
    { condition: "a verified SSH binding", hasPassword: true, binding: {}, available: true },
    { condition: "no password", hasPassword: false, binding: {}, available: false },
    { condition: "no login", hasPassword: true, binding: { username: null }, available: false },
    { condition: "a different host key", hasPassword: true, binding: { hostKeySha256: "other" }, available: false },
    { condition: "a different host", hasPassword: true, binding: { host: "other.example" }, available: false },
    { condition: "a non-SSH drive", hasPassword: true, binding: { driver: "LOCAL" }, available: false },
  ])("reports Windows SSH availability as $available with $condition", async ({ hasPassword, binding, available }) => {
    const server = { id: "win", teamId: "team-a", operatingSystem: "WINDOWS", host: "win.example", hostKeySha256: "pin" };
    const storageNode = { id: "visible", teamId: server.teamId, driver: "SFTP", host: server.host, port: 22,
      username: "fixture", hostKeySha256: server.hostKeySha256, ...binding };
    mocks.raw.mockResolvedValueOnce([{ total: 1, matching: 1, enabled: 1, storage: 1 }]).mockResolvedValueOnce([{ id: server.id }]);
    mocks.findMany.mockResolvedValue([{ ...server, storageNode }]);
    mocks.projection.mockResolvedValueOnce([{ id: server.id, teamId: server.teamId, hasPassword }]);
    const { servers } = await getServerInventory(session);
    expect(servers[0]?.windowsSshAvailable).toBe(available);
  });

  it("clamps against OS matching count, not all-server count", async () => {
    mocks.raw.mockResolvedValueOnce([{ total: 100, matching: 13, enabled: 80, storage: 0 }]).mockResolvedValueOnce([]);
    const result = await getServerInventory(session, { operatingSystem: "WINDOWS", page: 999 });
    expect(result.query.page).toBe(2);
    expect(result.stats.matching).toBe(13);
    expect((mocks.raw.mock.calls[1]![0] as Prisma.Sql).values.slice(-2)).toEqual([12, 12]);
  });
  it("returns empty OS results at page one without hydrating unrelated servers", async () => {
    mocks.raw.mockResolvedValueOnce([{ total: 100, matching: 0, enabled: 80, storage: 0 }]).mockResolvedValueOnce([]);
    const result = await getServerInventory(session, { operatingSystem: "WINDOWS", page: 999 });
    expect(result.query.page).toBe(1);
    expect(result.servers).toEqual([]);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect((mocks.raw.mock.calls[1]![0] as Prisma.Sql).values.slice(-2)).toEqual([12, 0]);
  });
  it("does not constrain OS when all is selected", async () => {
    mocks.raw.mockResolvedValueOnce([{ total: 40, matching: 40, enabled: 30, storage: 0 }]).mockResolvedValueOnce([]);
    await getServerInventory(session, { operatingSystem: "all" });
    for (const [sql] of mocks.raw.mock.calls) expect((sql as Prisma.Sql).sql).not.toContain('"operatingSystem"');
  });
});
