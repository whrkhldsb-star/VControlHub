import { expect, it } from "vitest";
import { jobDetailSelection, jobStatusOverrides } from "../detail-visibility";

const session = { userId: "viewer", currentTeamId: "team", roles: [], permissions: ["server:read" as const] };

it("requires server read permission and live grants for the linked VPS outcome", () => {
  expect(jobDetailSelection({ ...session, permissions: [] }, {}).vpsBackupRecord.where).toEqual({ id: { in: [] } });
  expect(jobDetailSelection(session, {}).vpsBackupRecord.where).toMatchObject({
    server: { AND: [{ teamId: "team" }, { OR: expect.arrayContaining([{ userAccess: { some: { userId: "viewer", canRead: true } } }]) }] },
  });
});

it("projects committed VPS completion without exposing another job or overriding cancellation", async () => {
  const updatedAt = new Date();
  const job = { id: "archive", type: "vps-backup.create", status: "FAILED", vpsBackupRecord: { status: "COMPLETED", updatedAt } };
  const result = await jobStatusOverrides([
    job, { ...job, id: "cancelled", status: "CANCELLED" }, { ...job, id: "hidden", vpsBackupRecord: null },
    { ...job, id: "other", type: "backup.create" },
  ], session);
  expect([...result.entries()]).toEqual([["archive", { status: "COMPLETED", updatedAt, errorMessage: null, progress: null }]]);
});
