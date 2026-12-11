// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import { GET } from "../route";

const userId = randomUUID(), teamId = randomUUID(), archived = randomUUID();
const session: SessionPayload = { userId, username: userId, roles: [], permissions: ["storage:read", "storage:write"], currentTeamId: teamId, mustChangePassword: false };
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session }) }));
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("storage node picker scoped continuation and direct lookup", () => {
  const id = (suffix: string) => teamId + suffix;
  const page = async (query: string) => (await GET(new Request(`http://local/api/storage/nodes?${query}`))).json();
  beforeAll(async () => {
    await prisma.team.createMany({ data: [teamId, archived].map(t => ({ id: t, name: t, slug: t, deletedAt: t === archived ? new Date() : null })) });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "fixture" } });
    await prisma.storageNode.createMany({ data: ["a", "b", "c", "z"].map(n => ({ id: id(n), teamId: n === "z" ? archived : teamId,
      name: n, driver: "LOCAL", basePath: "/fixture", createdAt: new Date("2020-01-01") })) });
    await prisma.userStorageAccess.create({ data: { userId, storageNodeId: id("b"), pathPrefix: "photos", canRead: true, canWrite: false } });
  });
  afterAll(async () => {
    await prisma.storageNode.deleteMany({ where: { teamId: { in: [teamId, archived] } } });
    await prisma.user.deleteMany({ where: { id: userId } }); await prisma.team.deleteMany({ where: { id: { in: [teamId, archived] } } });
  });
  it("preserves the public shape, operation grants, and archive checks on both page and id", async () => {
    const first = await page("operation=write&limit=1");
    expect(first).toEqual({ nodes: [{ id: id("a"), name: "a", driver: "LOCAL" }], nextCursor: id("a") });
    expect(await page(`operation=write&limit=1&cursor=${first.nextCursor}`)).toEqual({ nodes: [{ id: id("c"), name: "c", driver: "LOCAL" }] });
    expect(await page(`operation=write&id=${id("b")}`)).toEqual({ nodes: [] });
    expect(await page(`id=${id("b")}`)).toMatchObject({ nodes: [{ id: id("b") }] });
    session.roles = ["admin"]; session.currentTeamId = null;
    expect(await page(`id=${id("z")}`)).toEqual({ nodes: [] });
  });
});
