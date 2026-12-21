// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const auth = vi.hoisted(() => ({ session: null as SessionPayload | null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session: auth.session }) }));

const { DELETE } = await import("../[id]/route");
const { POST: toggle } = await import("../[id]/toggle/route");

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("which customer a server's disable and deletion are filed under", () => {
  const teamId = randomUUID();
  const userId = randomUUID();
  const serverId = randomUUID();
  const name = "lifecycle-ssh";
  // An administrator in the all-customers view: no customer is selected, yet the server belongs to one.
  const admin: SessionPayload = {
    userId, username: userId, roles: ["admin"], currentTeamId: null, mustChangePassword: false, permissions: ["server:write"],
  };
  const params = { params: Promise.resolve({ id: serverId }) };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "invalid", mustChangePassword: false } });
    await prisma.server.create({ data: {
      id: serverId, teamId, name, host: "93.184.216.203", port: 22, username: "root", connectionType: "PASSWORD",
      password: encryptServerPassword("ssh-old"), hostKeySha256: "SHA256:fixture", tags: [],
    } });
    auth.session = admin;
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { OR: [{ teamId }, { actorId: userId }] } });
    await prisma.server.deleteMany({ where: { teamId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.team.deleteMany({ where: { id: teamId } });
    await prisma.$disconnect();
  });

  it("files a disable under the server's customer, where that customer's auditors look", async () => {
    const response = await toggle(new Request(`http://local/api/servers/${serverId}/toggle`, {
      method: "POST", body: JSON.stringify({ enabled: false }),
    }), params);
    expect(response.status, await response.clone().text()).toBe(200);
    const rows = await prisma.auditLog.findMany({ where: { actorId: userId, action: "server.toggle" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ teamId, detail: { serverId, enabled: false } });
  });

  it("files a deletion under the server's customer too", async () => {
    const response = await DELETE(new Request(`http://local/api/servers/${serverId}`, {
      method: "DELETE", body: JSON.stringify({ confirmDelete: true, confirmName: name }),
    }), params);
    expect(response.status, await response.clone().text()).toBe(200);
    const rows = await prisma.auditLog.findMany({ where: { actorId: userId, action: "server.delete" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ teamId, detail: { serverId, name } });
  });
});
