// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { GET } from "@/app/api/search/route";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const auth = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock("@/lib/auth/api-session", () => ({ requireApiSession: auth.session, isSessionPayload: () => true }));
vi.mock("@/lib/quick-service/app-source-sync", () => ({ getRemoteApps: async () => [] }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("installed service search (PostgreSQL)", () => {
  const teamId = "search-" + randomUUID();
  const earlier = teamId + "-first", later = teamId + "-last";
  beforeEach(() => {
    auth.session.mockResolvedValue({ userId: teamId, roles: ["operator"], permissions: ["docker:manage"], currentTeamId: teamId });
  });
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.server.createMany({ data: [earlier, later].map(id => ({ id, teamId, name: id, host: id + ".test", username: "ops" })) });
    await prisma.quickService.createMany({ data: [
      ...Array.from({ length: 501 }, (_, i) => ({
        serverId: earlier, instanceKey: earlier, slug: "filler-" + i, name: "A " + i, image: "fixture", port: 8200,
      })),
      { serverId: later, instanceKey: later, slug: "ghost", name: "Z Ghost instance", image: "fixture", port: 2368, status: "running" },
    ] });
  });

  it("finds the 502nd instance by its key even when its slug belongs to a built-in app", async () => {
    const response = await GET(new Request("http://local/api/search?q=" + later));
    expect(response.status).toBe(200);
    expect((await response.json()).results).toEqual([
      expect.objectContaining({ id: "quick-service:ghost", label: "Z Ghost instance" }),
    ]);
  });
});
