// @vitest-environment node
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import type { SessionPayload } from "../session";

type Scenario = {
  table: string;
  prepare(id: string, session: SessionPayload): Promise<{
    read(visible: boolean): Promise<void>;
    write(): Promise<unknown>;
  }>;
};

const cases: Scenario[] = [
  {
    table: "command requests",
    async prepare(id, session) {
      const { listCommandRequestPage, getCommandRequestForViewer, reviewCommandRequest, cancelCommandRequest } =
        await import("@/lib/command/service-requests");
      const { dashboardCommands } = await import("@/lib/dashboard/attention-queries");
      const initial = (await listCommandRequestPage(session)).pendingCount;
      await prisma.commandRequest.create({ data: {
        id, teamId: id, requesterId: session.userId, title: id, command: "uptime", initiatedByType: "USER", origin: "USER_UI",
      } });
      const decision = { commandRequestId: id, approverId: session.userId, approved: false };
      return {
        async read(visible) {
          const page = await listCommandRequestPage(session, undefined, 10, { filter: "waiting_on_me" });
          expect(page.pendingCount).toBe(initial + Number(visible));
          expect((await dashboardCommands(session)).pendingApprovals).toBe(page.pendingCount);
          expect(page.requests.some(row => row.id === id)).toBe(visible);
          expect((await getCommandRequestForViewer(session, id))?.id).toBe(visible ? id : undefined);
          if (!visible) {
            await expect(reviewCommandRequest({ ...decision, approved: true }, session)).rejects.toMatchObject({ status: 404 });
            await expect(cancelCommandRequest({ commandRequestId: id, actorId: session.userId, session })).rejects.toMatchObject({ status: 404 });
          }
        },
        write: () => reviewCommandRequest(decision, session),
      };
    },
  },
];

async function customer(prepare: Scenario["prepare"]) {
  const id = randomUUID();
  const session: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: null, mustChangePassword: false };
  await prisma.team.create({ data: { id, name: id, slug: id } });
  await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
  return { id, session, probe: await prepare(id, session) };
}

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1").each(cases)(
  "all customers hides $table and refuses writes until the customer is restored",
  async ({ prepare }) => {
    assertDisposableTestDatabase();
    const { deleteTeam, restoreTeam } = await import("@/lib/team/service");
    // Approvals and voids are final. Exercise the write on a live control before archiving its twin.
    const control = await customer(prepare);
    await control.probe.read(true);
    await control.probe.write();
    const { id, session, probe } = await customer(prepare);
    await probe.read(true);
    await deleteTeam(id, session);
    await probe.read(false);
    await expect(probe.write()).rejects.toMatchObject({ status: 404 });
    await restoreTeam(id, session);
    await probe.read(true);
    await probe.write();
  },
);
