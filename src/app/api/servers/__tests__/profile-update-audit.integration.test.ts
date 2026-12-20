// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { encrypt } from "@/lib/crypto/service";
import { prisma } from "@/lib/db";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const auth = vi.hoisted(() => ({ session: null as SessionPayload | null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session: auth.session }) }));

const { PATCH } = await import("../[id]/route");
const { GET: exportAudit } = await import("@/app/api/audit/export/route");

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("what a server profile save records in the audit log", () => {
  const teamId = randomUUID();
  const userId = randomUUID();
  const windowsId = randomUUID();
  const linuxId = randomUUID();
  const admin: SessionPayload = {
    userId, username: userId, roles: ["admin"], currentTeamId: teamId, mustChangePassword: false,
    permissions: ["server:write", "audit:read"],
  };
  // What the edit dialog sends on every save: each field, its password boxes left blank to keep the stored ones.
  const windowsForm = {
    operatingSystem: "WINDOWS", name: "billing-rdp", host: "93.184.216.201", port: "3389", username: "Administrator",
    description: "old", tags: "", policyTags: "", managementMode: "DIRECT", rdpPassword: "", rdpDomain: "",
    rdpCertificateSha256: "", windowsSftpPort: "22", windowsSftpUsername: "", windowsSftpPassword: "", windowsSftpPath: "",
    costMonthlyAmount: "", costCurrency: "CNY", costProvider: "", expiresOn: "", trafficQuotaGb: "", trafficQuotaMode: "sum",
  };
  const linuxForm = {
    operatingSystem: "LINUX", name: "billing-ssh", host: "93.184.216.202", port: "22", username: "root",
    description: "old", tags: "", policyTags: "", managementMode: "DIRECT", connectionType: "PASSWORD", password: "",
    storagePath: "", costMonthlyAmount: "", costCurrency: "CNY", costProvider: "", expiresOn: "", trafficQuotaGb: "",
    trafficQuotaMode: "sum",
  };

  /** Save through the route; the one audit entry the save wrote. */
  async function save(id: string, form: Record<string, string>, session = admin) {
    auth.session = session;
    const before = await prisma.auditLog.findMany({ where: { actorId: userId }, select: { id: true } });
    const request = new Request(`http://local/api/servers/${id}`, {
      method: "PATCH", headers: { cookie: "vps-locale=zh" }, body: JSON.stringify(form),
    });
    const response = await PATCH(request, { params: Promise.resolve({ id }) });
    expect(response.status, await response.clone().text()).toBe(200);
    const written = await prisma.auditLog.findMany({ where: { actorId: userId, id: { notIn: before.map(row => row.id) } } });
    expect(written).toHaveLength(1);
    expect(written[0]!.action).toBe("server.update");
    return written[0]!;
  }

  async function csv(locale: "zh" | "en") {
    auth.session = admin;
    const response = await exportAudit(new Request("http://local/api/audit/export?action=server.update", {
      headers: { cookie: `vps-locale=${locale}` },
    }));
    expect(response.status).toBe(200);
    return response.text();
  }

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "invalid", mustChangePassword: false } });
    await prisma.server.create({ data: {
      id: windowsId, teamId, name: windowsForm.name, host: windowsForm.host, port: 3389, username: "Administrator",
      operatingSystem: "WINDOWS", connectionType: "PASSWORD", rdpPassword: encrypt("rdp-old"), description: "old", tags: [],
    } });
    await prisma.server.create({ data: {
      id: linuxId, teamId, name: linuxForm.name, host: linuxForm.host, port: 22, username: "root", connectionType: "PASSWORD",
      password: encryptServerPassword("ssh-old"), hostKeySha256: "SHA256:fixture", description: "old", tags: [],
    } });
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { OR: [{ teamId }, { actorId: userId }] } });
    await prisma.server.deleteMany({ where: { teamId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.team.deleteMany({ where: { id: teamId } });
    await prisma.$disconnect();
  });

  it("[U5-10] records a description edit as that change alone, not as a password update", async () => {
    for (const [id, form] of [[windowsId, windowsForm], [linuxId, linuxForm]] as const) {
      const row = await save(id, { ...form, description: "new" });
      expect(row.teamId).toBe(teamId);
      expect(row.detail).toEqual({ serverId: id, name: form.name, changes: { description: { before: "old", after: "new" } } });
    }
  });

  it("[U5-10] records a password change as replaced without its value, under the server's customer in every view", async () => {
    const row = await save(windowsId, { ...windowsForm, description: "new", rdpPassword: "rdp-new" }, { ...admin, currentTeamId: null });
    expect(row.detail).toEqual({ serverId: windowsId, name: windowsForm.name, changes: { rdpPassword: { credential: "replaced" } } });
    expect(row.teamId).toBe(teamId);
    expect(JSON.stringify(row.detail)).not.toContain("rdp-new");
    const unchanged = await save(linuxId, { ...linuxForm, description: "new" });
    expect(unchanged.detail).toEqual({ serverId: linuxId, name: linuxForm.name, changes: {} });
  });

  it("[U5-10] exports the changes in words in both languages and marks a save recorded before changes were", async () => {
    await prisma.auditLog.create({ data: {
      teamId, actorType: "USER", actorId: userId, action: "server.update", createdAt: new Date(Date.now() - 3_600_000),
      detail: { serverId: windowsId, fields: ["description", "rdpPassword"] },
    } });
    const zh = await csv("zh");
    expect(zh).toContain("changes=描述：old → new");
    expect(zh).toContain("changes=RDP 密码：已替换");
    expect(zh).toContain("changes=没有改动已保存的设置");
    expect(zh).toContain("fields=当时只记录了表单提交的字段，未记录实际改动：描述、RDP 密码");
    const en = await csv("en");
    expect(en).toContain("changes=Description: old → new");
    expect(en).toContain("changes=RDP password: replaced");
    expect(en).not.toContain("rdp-new");
  });
});
