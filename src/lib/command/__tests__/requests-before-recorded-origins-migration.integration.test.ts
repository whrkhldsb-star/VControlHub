// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { CommandOrigin } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { listCommandRequestPage } from "../service-requests";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261221050100_command_requests_before_recorded_origins";
const REQUIRED = "20261222020000_command_requests_require_origin";

/**
 * Requests filed before the origin column hold none, and the hub inferred one from the key and the initiator when it
 * read them. The migration stores that origin, and the requests page shows and filters by the column alone. Once every
 * request has one, the column refuses a request without one.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("command requests filed before the origin column", () => {
  const id = "w4leftover-" + randomUUID();
  const admin: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  /** A request as releases before the column wrote it: no origin. */
  const request = async (idempotencyKey: string | null, initiatedByType: "USER" | "ASSISTANT", origin: CommandOrigin | null = null) => {
    const row = await prisma.commandRequest.create({ data: {
      title: id, command: "uptime", teamId: id, requesterId: id, initiatedByType, idempotencyKey, origin: origin ?? "USER_UI", status: "COMPLETED",
      targets: { create: { serverId: id, status: "COMPLETED" } },
    } });
    if (!origin) await prisma.$executeRaw`UPDATE command_requests SET origin = NULL WHERE id = ${row.id}`;
    return row;
  };
  // The statement runs over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { command_requests: `"requesterId" = '${id}'` });
  // The column as the releases before the requirement left it.
  const allowMissingOrigin = () => prisma.$executeRawUnsafe(`ALTER TABLE "command_requests" ALTER COLUMN "origin" DROP NOT NULL`);
  const requireOrigin = () => prisma.$executeRawUnsafe(`ALTER TABLE "command_requests" ALTER COLUMN "origin" SET NOT NULL`);
  const stored = async (rowId: string) => (await prisma.commandRequest.findUniqueOrThrow({ where: { id: rowId } })).origin;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: "recorded-origins.invalid", username: "fixture" } });
  });
  afterAll(async () => {
    await prisma.commandRequest.deleteMany({ where: { requesterId: id } });
    // A run that failed half-way leaves the column as the releases before the requirement had it.
    await requireOrigin();
    await prisma.server.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("stores the origin each was shown with, which the requests page then filters by, then refuses a request without one", async () => {
    await allowMissingOrigin();
    const cases: Array<[string | null, "USER" | "ASSISTANT", CommandOrigin]> = [
      // A deployment run by the assistant is a deployment, not "AI".
      [`deployment-rollback:${id}`, "ASSISTANT", "DEPLOYMENT_ROLLBACK"],
      [`deployment:${id}`, "ASSISTANT", "DEPLOYMENT"],
      [`ai-hosted-action:${id}`, "ASSISTANT", "AI_CHAT"],
      [`ai-automation:${id}`, "ASSISTANT", "AI_AUTOMATION"],
      [`scheduled-task:${id}`, "USER", "SCHEDULED_TASK"],
      [`playbook:${id}`, "USER", "PLAYBOOK"],
      [`api:${id}`, "USER", "API"],
      [null, "ASSISTANT", "AI_CHAT"],
      [null, "USER", "USER_UI"],
    ];
    const rows = [];
    for (const [key, initiator] of cases) rows.push(await request(key, initiator));
    // A request that records its origin keeps it, whatever its key says.
    const recorded = await request(`playbook:${id}:recorded`, "USER", "API");

    await migrate();

    for (const [index, [, , origin]] of cases.entries()) expect(await stored(rows[index]!.id)).toBe(origin);
    expect(await stored(recorded.id)).toBe("API");
    const playbooks = await listCommandRequestPage(admin, undefined, 50, { origin: "PLAYBOOK" });
    expect(playbooks.requests.map((row) => [row.id, row.origin])).toEqual([[rows[5]!.id, "PLAYBOOK"]]);
    const people = await listCommandRequestPage(admin, undefined, 50, { origin: "USER_UI" });
    expect(people.requests.map((row) => row.id)).toEqual([rows[8]!.id]);

    // Written between the two migrations (the demonstration seed filed its request without an origin).
    const between = await request(`deployment:${id}:between`, "USER");
    await applyMigrationSql(REQUIRED);
    expect(await stored(between.id)).toBe("DEPLOYMENT");
    await expect(prisma.$executeRaw`UPDATE command_requests SET origin = NULL WHERE id = ${recorded.id}`).rejects.toThrow(/origin/);

    await migrate();
    await applyMigrationSql(REQUIRED);
    for (const [index, [, , origin]] of cases.entries()) expect(await stored(rows[index]!.id)).toBe(origin);
    expect([await stored(recorded.id), await stored(between.id)]).toEqual(["API", "DEPLOYMENT"]);
  });
});
