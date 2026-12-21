// @vitest-environment node
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const runIntegration = vi.hoisted(() => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1");
const fault = vi.hoisted(() => ({ model: "" }));
vi.mock("@/lib/db", async original => {
  const db = await original<typeof import("@/lib/db")>();
  if (!runIntegration) return db;
  return { ...db, prisma: db.prisma.$extends({ query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        if (model === fault.model && operation === "create") throw new Error("injected write failure");
        return query(args);
      },
    },
  } }) };
});
vi.mock("@/lib/notification/service", () => ({ notifyCommandResult: vi.fn(async () => {}) }));
import { prisma } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { commandLog } from "../execution-log-messages";
import { readCommandReissue } from "../reissue";
import { cancelCommandRequest } from "../request-cancellation";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const TIMEOUT_ACTOR = "system:playbook-timeout";
const journalLine = (actor: string) =>
  `Command cancellation requested by ${actor}; signalled 0 local transports; awaiting executor acknowledgement for running targets.`;

/** Sessions of this database waiting for a lock: the two callers queued behind the row lock. */
async function waitForLockWaiters(count: number) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row!.waiting >= count) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${count} sessions queued on the request row`);
}

describe.runIf(runIntegration)("who won a command's cancellation", () => {
  const id = "w3cancel-" + randomUUID();
  const session = { userId: id, currentTeamId: id, roles: ["admin" as const] };
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.server.create({ data: { id, teamId: id, host: "fixture.invalid", name: id, username: "fixture", tags: [] } });
  });
  afterAll(async () => {
    fault.model = "";
    await prisma.commandRequest.deleteMany({ where: { requesterId: id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });
  const request = (status: "RUNNING" | "APPROVED") => prisma.commandRequest.create({ data: {
    teamId: id, title: id, command: "uptime", status, requesterId: id, initiatedByType: "USER", origin: "USER_UI",
    targets: { create: { serverId: id, status } },
  } });
  /** What the executor does once the stop reaches the target: the target ends CANCELLED, then the request. */
  const acknowledge = async (commandRequestId: string) => {
    await prisma.commandTarget.updateMany({ where: { commandRequestId, status: "CANCELLING" }, data: { status: "CANCELLED", exitCode: 130, finishedAt: new Date() } });
    await prisma.commandRequest.updateMany({ where: { id: commandRequestId, status: "CANCELLING" }, data: { status: "CANCELLED", workerId: null, workerHeartbeatAt: null } });
  };

  it("[ARCH-3] gives the cancellation to one of two racing connections and commits the winner's source with the status", async () => {
    const row = await request("RUNNING");
    let locked!: () => void;
    let release!: () => void;
    const holding = new Promise<void>(resolve => { locked = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    // A third connection holds the row, so both callers read RUNNING and then queue on the compare-and-swap.
    const holder = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM command_requests WHERE id = ${row.id} FOR UPDATE`;
      locked();
      await released;
    }, { timeout: 20_000 });
    await holding;
    const racers = [
      cancelCommandRequest({ commandRequestId: row.id, actorId: id, session }).then(() => "OPERATOR" as const),
      cancelCommandRequest({ commandRequestId: row.id, actorId: TIMEOUT_ACTOR, source: "TIMEOUT" }).then(() => "TIMEOUT" as const),
    ];
    try {
      await waitForLockWaiters(2);
    } finally {
      release();
      await holder;
    }
    const outcomes = await Promise.allSettled(racers);
    const winners = outcomes.flatMap(outcome => outcome.status === "fulfilled" ? [outcome.value] : []);
    const losers = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason] : []);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toBeInstanceOf(BusinessError);
    const after = await prisma.commandRequest.findUniqueOrThrow({ where: { id: row.id }, include: { targets: true, executionLogs: true } });
    expect(after).toMatchObject({ status: "CANCELLING", cancellationSource: winners[0], targets: [{ status: "CANCELLING" }] });
    // The loser wrote nothing: one journal line, the winner's.
    expect(after.executionLogs.map(log => log.summary)).toEqual([commandLog("requestsPage.log.cancelling", { count: 0 })]);
  });

  it("[ARCH-3] keeps the timeout's win when the journal line after the commit is never written", async () => {
    const timedOut = await request("RUNNING");
    const stopped = await request("RUNNING");
    fault.model = "ExecutionLog";
    try {
      // The journal is for people: its failed write is logged, and the committed cancellation still answers.
      await expect(cancelCommandRequest({ commandRequestId: timedOut.id, actorId: TIMEOUT_ACTOR, source: "TIMEOUT" })).resolves.toMatchObject({ status: "CANCELLING" });
      await expect(cancelCommandRequest({ commandRequestId: stopped.id, actorId: id, session })).resolves.toMatchObject({ status: "CANCELLING" });
    } finally { fault.model = ""; }
    expect(await prisma.commandRequest.findUniqueOrThrow({ where: { id: timedOut.id }, include: { executionLogs: true } }))
      .toMatchObject({ status: "CANCELLING", cancellationSource: "TIMEOUT", executionLogs: [] });
    // Still running until the executor confirms the stop.
    expect(await readCommandReissue(timedOut.id)).toEqual({ status: "CANCELLING", refusal: "active" });
    await acknowledge(timedOut.id);
    await acknowledge(stopped.id);
    expect(await readCommandReissue(timedOut.id)).toEqual({ status: "CANCELLED", refusal: null });
    expect(await readCommandReissue(stopped.id)).toEqual({ status: "CANCELLED", refusal: "cancelled" });
  });

  it("[ARCH-3] records a call with a session as the operator's, whatever source it names", async () => {
    const row = await request("APPROVED");
    const claimsTimeout = { commandRequestId: row.id, actorId: id, session, source: "TIMEOUT" } as unknown as Parameters<typeof cancelCommandRequest>[0];
    await expect(cancelCommandRequest(claimsTimeout)).resolves.toMatchObject({ status: "CANCELLED" });
    expect(await prisma.commandRequest.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ cancellationSource: "OPERATOR" });
    expect(await readCommandReissue(row.id)).toEqual({ status: "CANCELLED", refusal: "cancelled" });
  });

  it("[ARCH-3] carries an older timeout cancellation over by its exact journal line, and nothing else", async () => {
    const old = async (journal: { summary: string; serverId?: string } | null, status: "CANCELLED" | "FAILED" = "CANCELLED", source: "OPERATOR" | null = null) => {
      const row = await prisma.commandRequest.create({ data: {
        teamId: id, title: id, command: "uptime", status, requesterId: id, initiatedByType: "USER", origin: "USER_UI", cancellationSource: source,
        targets: { create: { serverId: id, status: status === "FAILED" ? "FAILED" : "CANCELLED", exitCode: status === "FAILED" ? 1 : 130 } },
      } });
      if (journal) await prisma.executionLog.create({ data: { commandRequestId: row.id, serverId: journal.serverId ?? null, summary: journal.summary } });
      return row.id;
    };
    const rows = {
      timeout: await old({ summary: journalLine(TIMEOUT_ACTOR) }),
      timeoutThenFailed: await old({ summary: journalLine(TIMEOUT_ACTOR) }, "FAILED"),
      person: await old({ summary: journalLine(id) }),
      otherActor: await old({ summary: journalLine(`${TIMEOUT_ACTOR}-x`) }),
      onTarget: await old({ summary: journalLine(TIMEOUT_ACTOR), serverId: id }),
      neverWritten: await old(null),
      alreadyRecorded: await old({ summary: journalLine(TIMEOUT_ACTOR) }, "CANCELLED", "OPERATOR"),
    };
    const migration = readFileSync(path.resolve("prisma/migrations/20261220120000_command_cancellation_source/migration.sql"), "utf8");
    const conversions = migration.match(/^UPDATE "command_requests"[\s\S]*?;$/gm)!;
    expect(conversions).toHaveLength(1);
    // Scoped to this suite's rows while other suites share the database: the statement is the migration's own.
    const convert = () => prisma.$executeRawUnsafe(conversions[0]!.replace(/;$/, ' AND r."requesterId" = $1'), id);
    expect(await convert()).toBe(2);
    expect(await convert()).toBe(0);
    const sources = Object.fromEntries(await Promise.all(Object.entries(rows).map(async ([name, rowId]) =>
      [name, (await prisma.commandRequest.findUniqueOrThrow({ where: { id: rowId } })).cancellationSource] as const)));
    expect(sources).toEqual({
      timeout: "TIMEOUT", timeoutThenFailed: "TIMEOUT", person: null, otherActor: null, onTarget: null, neverWritten: null, alreadyRecorded: "OPERATOR",
    });
    // The reader needs nothing else: only the converted timeout may be followed by a new request.
    expect(await readCommandReissue(rows.timeout)).toEqual({ status: "CANCELLED", refusal: null });
    expect(await readCommandReissue(rows.person)).toEqual({ status: "CANCELLED", refusal: "cancelled" });
    expect(await readCommandReissue(rows.neverWritten)).toEqual({ status: "CANCELLED", refusal: "cancelled" });
  });
});
