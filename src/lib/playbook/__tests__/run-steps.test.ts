import { describe, expect, it, vi } from "vitest";
import { getPlaybookRun } from "../run-service";

const mocks = vi.hoisted(() => ({ runFindFirst: vi.fn(), serverFindMany: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: { playbookRun: { findFirst: mocks.runFindFirst }, server: { findMany: mocks.serverFindMany } },
}));

describe("playbook run steps", () => {
  it("keeps the queued order and target names after edits and redacts the rendered dry run", async () => {
    const step = {
      name: "Check site", type: "run_command", id: "check",
      config: { command: "echo {{site}} {{token}}", variables: { site: "beijing", token: "private-value" }, serverIds: ["srv1", "gone"] },
    };
    const state = {
      schemaVersion: 2, targetNames: { srv1: "Original", gone: "Revoked" },
      stepsSnapshot: [step, { ...step, id: "later", name: "Record result" }],
    };
    const row = { id: "fixture", teamId: "team1", dryRun: true, status: "completed", executionState: state,
      stepResults: [{ stepId: "check", status: "dry_run", summaryCode: "dry_run" }] };
    mocks.runFindFirst.mockResolvedValue(row);
    mocks.serverFindMany.mockResolvedValue([{ id: "srv1", name: "Renamed", teamId: "team1" }]);
    const session = { userId: "u1", roles: ["admin" as const], currentTeamId: "team1" };
    const projected = await getPlaybookRun(row.id, session);
    expect(projected?.stepPlan).toEqual([
      { stepId: "check", name: "Check site", targets: ["Original"], preview: "echo beijing [REDACTED]" },
      { stepId: "later", name: "Record result", targets: ["Original"], preview: "echo beijing [REDACTED]" },
    ]);
    expect(JSON.stringify(projected)).not.toMatch(/private-value|Revoked|Renamed/);
    const hidden = await getPlaybookRun(row.id, { ...session, roles: [], permissions: ["playbook:read"] });
    expect(hidden?.stepPlan[0]).toEqual({ stepId: "check", name: "Check site", targets: [] });
    mocks.runFindFirst.mockResolvedValue({ ...row, dryRun: false, status: "cancelled" });
    expect((await getPlaybookRun(row.id, session))?.stepPlan[0]).not.toHaveProperty("preview");
  });
});
