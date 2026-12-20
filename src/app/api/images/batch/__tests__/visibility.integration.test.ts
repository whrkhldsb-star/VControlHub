// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { POST } from "../route";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const actor = vi.hoisted(() => ({ userId: "", currentTeamId: "", roles: [], permissions: ["image:write"] }));
vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: async (req: Request, _options: unknown, run: (ctx: unknown) => Promise<Response>) => run({ session: actor, body: await req.json() }),
}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn() }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("atomic image visibility changes", () => {
  const prefix = "image-visibility-" + randomUUID();
  const ids = ["private", "public", "other"].map(name => prefix + name);
  beforeAll(async () => {
    assertDisposableTestDatabase();
    actor.userId = actor.currentTeamId = prefix;
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.user.createMany({ data: [prefix, prefix + "other"].map(id => ({ id, username: id, passwordHash: "fixture" })) });
    await prisma.imageUpload.createMany({ data: ids.map((id, i) => ({
      id, filename: id, storageKey: id, mimeType: "image/png", sizeBytes: 1, isPublic: i === 1,
      teamId: prefix, userId: i === 2 ? prefix + "other" : prefix,
    })) });
  });
  afterAll(async () => {
    await prisma.imageUpload.deleteMany({ where: { id: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: [prefix, prefix + "other"] } } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });
  it("changes only owned images that need it, even when a mixed request is retried concurrently", async () => {
    const apply = async (action: string) => {
      const response = await POST(new Request("https://test/api/images/batch", { method: "POST", body: JSON.stringify({ action, ids }) }));
      return (await response.json()).updated;
    };
    const visibility = async () => {
      const rows = await prisma.imageUpload.findMany({ where: { id: { in: ids } } });
      return ids.map(id => rows.find(row => row.id === id)!.isPublic);
    };
    expect((await Promise.all([apply("setPublic"), apply("setPublic")])).sort()).toEqual([0, 1]);
    expect(await visibility()).toEqual([true, true, false]);
    expect(await apply("setPrivate")).toBe(2);
    expect(await apply("setPrivate")).toBe(0);
    expect(await visibility()).toEqual([false, false, false]);
  });
});
