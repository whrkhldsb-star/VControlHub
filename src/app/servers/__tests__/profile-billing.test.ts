import { serverRequest } from "./server-route-request";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverProfileTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { t } from "@/lib/i18n/service-translations";
import { updateServerProfile } from "@/lib/server/service";

// Exercise the real form, validation, platform selection and write. Separate
// clients make a write outside the storage transaction observable.
const { db, tx, audit, revalidatePath, requirePermission } = vi.hoisted(() => {
  const writes = () => ({ create: vi.fn(), update: vi.fn(), updateMany: vi.fn() });
  const tx = {
    server: writes(),
    storageNode: { ...writes(), count: vi.fn(async () => 0) },
    shareLink: { updateMany: vi.fn() },
  };
  const db = {
    server: { ...writes(), findFirst: vi.fn(), findUnique: vi.fn() },
    serverFileProxy: { count: vi.fn(async () => 0) },
    $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
  };
  return { db, tx, audit: vi.fn(), revalidatePath: vi.fn(), requirePermission: vi.fn() };
});

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: async (permission: string) => {
    const session = await requirePermission(permission);
    return session instanceof Response ? session : { session };
  },
}));
vi.mock("@/lib/auth/authorization", () => ({ requirePermission, sessionHasPermission: () => false }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: audit }));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(),
}));
vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer: vi.fn(async () => ({})),
  execRemoteCommand: vi.fn(async () => ({ exitCode: 0, stdout: "vcontrolhub-ssh-ready", stderr: "" })),
  createRemoteDirectory: vi.fn(),
  listRemoteDirectory: vi.fn(),
}));
vi.mock("@/lib/ssh/os-dialect", () => ({
  detectOsDialect: vi.fn(async () => ({ dialect: { distroName: "Linux" }, fallback: false })),
  serializeDialect: vi.fn(() => "{}"),
}));
vi.mock("@/lib/storage/service-nodes", () => ({
  checkStorageNodeHealth: vi.fn(async () => ({ healthStatus: "HEALTHY" })),
}));

const session: TeamSession = { userId: "admin", roles: ["admin"], currentTeamId: "team-a" };
const billing = { expiresOn: "2026-11-09", trafficQuotaGb: "1.5", trafficQuotaMode: "out" };
const stored = {
  expiresAt: new Date("2026-11-09T15:59:59.000Z"),
  trafficQuotaBytes: BigInt(1610612736),
  trafficQuotaMode: "out",
};
const sftp = {
  windowsSftpEnabled: "on", windowsSftpUsername: "files", windowsSftpPassword: "sftp-secret",
  windowsSftpPath: "/C:/files",
};

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

function expectNoBillingWrite(data: object) {
  for (const key of Object.keys(stored)) expect(data).not.toHaveProperty(key);
}

beforeEach(() => {
  vi.clearAllMocks();
  requirePermission.mockResolvedValue(session);
});

describe.each(["LINUX", "WINDOWS"] as const)("%s profile billing", (operatingSystem) => {
  const windows = operatingSystem === "WINDOWS";
  const profile = {
    operatingSystem, serverId: "server-a", name: "renamed", host: "8.8.8.8", username: "ops",
    port: windows ? "3389" : "22", connectionType: "PASSWORD", policyTags: "Prod, prod",
  };
  const credentials: Record<string, string> = windows ? { rdpPassword: "new-rdp" } : { password: "new-ssh" };
  const current = {
    ...profile, id: profile.serverId, teamId: session.currentTeamId, name: "old name",
    expiresAt: new Date("2025-01-01"), trafficQuotaBytes: BigInt(1024), trafficQuotaMode: "max",
    port: Number(profile.port), managementMode: "DIRECT", enabled: true, origin: "CUSTOMER",
    password: windows ? null : "saved-ssh", rdpPassword: windows ? "saved-rdp" : null,
    sshKeyId: null, hostKeySha256: null, directGatewayKeyVersion: 1, directGatewayDesiredEnabled: false,
    createdAt: new Date(), updatedAt: new Date(), tags: [], policyTags: ["prior"], storageNode: null,
    description: null, syncTargetAuth: "inherit", agentTokenHash: null, rdpDomain: null, rdpIgnoreCertificate: false,
    rdpCertificateSha256: null, costAutoSync: false, costMonthlyAmount: null, costCurrency: "CNY", costProvider: null,
  };
  const writer = windows ? tx.server : db.server;

  beforeEach(() => {
    // Duplicate endpoint lookups select a few columns. Profile reads include relations.
    db.server.findFirst.mockImplementation(({ include }) => include ? current : null);
    db.server.findUnique.mockResolvedValue(current);
    for (const client of [db, tx]) {
      client.server.create.mockResolvedValue(current);
      client.server.update.mockResolvedValue(current);
    }
  });

  it.each(windows ? [false, true] : [false])("creates the server with billing in the initial insert (Windows SFTP %s)", async (withSftp) => {
    const data = form({
      ...profile, ...credentials, ...billing, ...(withSftp && sftp),
      approvedHostKeySha256: "SHA256:fixture",
    });
    const result = await serverRequest("create", data);
    expect(result.error).toBeUndefined();
    expect(result.success).toBeTruthy();
    const transactional = !windows || withSftp;
    const insert = transactional ? tx.server.create : db.server.create;
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      data: expect.objectContaining({ name: profile.name, teamId: current.teamId, policyTags: ["prod"], ...stored }),
    }));
    expect(transactional ? db.server.create : tx.server.create).not.toHaveBeenCalled();
    expect(tx.storageNode.create).toHaveBeenCalledTimes(transactional ? 1 : 0);
    expect(db.$transaction).toHaveBeenCalledTimes(transactional ? 1 : 0);
    // Linux can still record dialect and onboarding status after provisioning.
    for (const [write] of db.server.update.mock.calls) expectNoBillingWrite(write.data);
    expect(tx.server.update).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(session.userId, "server.create", {
      serverId: current.id, name: profile.name, host: profile.host,
    }, undefined, current.teamId);
    expect(revalidatePath).toHaveBeenCalledWith("/servers");
  });

  it("writes normalized billing in the guarded rename and audits the stored columns", async () => {
    const result = await serverRequest("update", form({ ...profile, ...billing }));
    expect(result.error).toBeUndefined();
    expect(result.success).toBeTruthy();
    expect(writer.update).toHaveBeenCalledExactlyOnceWith({
      where: expect.objectContaining({
        id: current.id, teamId: current.teamId, AND: serverProfileTeamWhere(session),
        host: current.host, password: current.password, ...(windows && { rdpPassword: current.rdpPassword }),
      }),
      data: expect.objectContaining({ name: profile.name, policyTags: ["prod"], ...stored }),
    });
    expect(windows ? db.server.update : tx.server.update).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(windows ? 1 : 0);
    expect(audit).toHaveBeenCalledWith(session.userId, "server.update", {
      serverId: current.id, name: expect.any(String), changes: {
        name: { before: "old name", after: profile.name },
        policyTags: { before: ["prior"], after: ["prod"] },
        expiresOn: { before: "2025-01-01", after: billing.expiresOn },
        trafficQuotaGb: { before: 0, after: 1.5 },
        trafficQuotaMode: { before: "max", after: "out" },
      },
    }, undefined, current.teamId);
    for (const path of ["/", "/servers", "/storage", "/files"]) expect(revalidatePath).toHaveBeenCalledWith(path);
  });

  it("preserves existing billing when the form omits the controls", async () => {
    expect((await serverRequest("update", form(profile))).error).toBeUndefined();
    expect(writer.update).toHaveBeenCalledOnce();
    expectNoBillingWrite(writer.update.mock.calls[0]![0].data);
    const { changes } = audit.mock.calls[0]![2];
    for (const key of ["expiresOn", "trafficQuotaGb", "trafficQuotaMode"]) expect(changes).not.toHaveProperty(key);
  });

  it("clears only explicitly emptied fields and reports only those billing changes", async () => {
    const result = await serverRequest("update", form({ ...profile, trafficQuotaGb: "", expiresOn: "" }));
    expect(result.error).toBeUndefined();
    const { data } = writer.update.mock.calls[0]![0];
    expect(data).toMatchObject({ name: profile.name, expiresAt: null, trafficQuotaBytes: null });
    expect(data).not.toHaveProperty("trafficQuotaMode");
    const { changes } = audit.mock.calls[0]![2];
    expect(changes).toMatchObject({ expiresOn: { before: "2025-01-01", after: null }, trafficQuotaGb: { before: 0, after: null } });
    expect(changes).not.toHaveProperty("trafficQuotaMode");
  });

  it.each([
    { expiresOn: "2026-02-30", trafficQuotaGb: "1", errorKey: "backend.server.billing.expiryInvalid" },
    { expiresOn: "2026-02-03", trafficQuotaGb: "-7", errorKey: "backend.server.billing.quotaInvalid" },
  ])("rejects $errorKey before creating or updating a row", async ({ expiresOn, trafficQuotaGb, errorKey }) => {
    const data = form({ ...profile, ...credentials, ...billing, expiresOn, trafficQuotaGb });
    for (const operation of ["create", "update"] as const) {
      expect(await serverRequest(operation, data)).toMatchObject({ error: t(errorKey) });
    }
    expect(db.server.findFirst).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.server.create).not.toHaveBeenCalled();
    expect(db.server.update).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses a customer's policy tag change before any billing write", async () => {
    await expect(updateServerProfile(current.id, { billing, policyTags: ["new"] }, {
      ...session, roles: ["operator"],
    })).rejects.toMatchObject({ status: 403 });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.server.update).not.toHaveBeenCalled();
  });
});

it("keeps Linux billing in the transaction that moves the endpoint and revokes inherited shares", async () => {
  const current = {
    id: "linux", name: "server", host: "8.8.8.8", username: "ops", port: 22, teamId: session.currentTeamId,
    operatingSystem: "LINUX", managementMode: "DIRECT", connectionType: "PASSWORD", password: "old", sshKeyId: null,
    enabled: true, directGatewayKeyVersion: 1, tags: [], createdAt: new Date(), updatedAt: new Date(),
  };
  db.server.findFirst.mockImplementation(({ include }) => include ? current : null);
  tx.server.update.mockResolvedValue(current);
  await updateServerProfile(current.id, {
    host: "8.8.4.4", password: "new", approvedHostKeySha256: "SHA256:fixture", billing,
  }, session);
  expect(tx.server.update).toHaveBeenCalledExactlyOnceWith({
    where: expect.objectContaining({ id: current.id, teamId: current.teamId, host: current.host }),
    data: expect.objectContaining({ host: "8.8.4.4", ...stored }),
  });
  expect(tx.shareLink.updateMany).toHaveBeenCalledOnce();
  expect(db.server.update).not.toHaveBeenCalled();
});

afterEach(() => {
  expect(db.server.updateMany).not.toHaveBeenCalled();
  expect(tx.server.updateMany).not.toHaveBeenCalled();
});
