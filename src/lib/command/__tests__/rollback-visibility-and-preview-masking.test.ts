import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetOperationHarness, sqlText } from "@/test/operation-harness";

const h = await vi.hoisted(async () => (await import("@/test/operation-harness")).createOperationHarness());

vi.mock("@/lib/db", () => h.modules.db());
vi.mock("@/lib/command/service", () => h.modules.commandService());
vi.mock("@/lib/command/service-execution", () => h.modules.commandExecution());
vi.mock("@/lib/notification/service", () => h.modules.notification());
vi.mock("@/lib/notification/operation-task-events", () => h.modules.operationTaskEvents());
vi.mock("@/lib/auth/audit-log", () => h.modules.auditLog());
vi.mock("@/lib/auth/command-execution-authz", () => h.modules.commandExecutionAuthz());
vi.mock("@/lib/auth/owner-session", () => h.modules.ownerSession());
vi.mock("@/lib/concurrency/advisory-lock", () => h.modules.advisoryLock());
vi.mock("@/lib/command/approval-policy-settings", () => h.modules.approvalPolicySettings());
vi.mock("../target-availability", (importOriginal) => h.modules.targetAvailability(importOriginal));
vi.mock("@/lib/job/service", () => h.modules.jobService());
vi.mock("node:fs", (importOriginal) => h.modules.nodeFs(importOriginal));
vi.mock("@/lib/settings/runtime", () => h.modules.runtimeSettings());
vi.mock("@/lib/storage/access-control", () => h.modules.storageAccess());
vi.mock("@/lib/sync/service-crud", () => h.modules.syncCrud());
import { getCommandRequestDetailForViewer, listCommandRequestPage } from "@/lib/command/service-requests";
import { resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { fetchTargetOutputTails, maskedTailFromWindow } from "@/lib/command/target-output";
import { listOperationTaskResult } from "@/lib/operation-task/service";

beforeEach(() => resetOperationHarness(h));

/* ── 4. A rollback's text belongs to the deployment author ───────────────── */

describe("P1: starting someone else's rollback does not expose its command text", () => {
  const peer = { userId: "peer", roles: ["operator" as const], currentTeamId: "team_a", permissions: ["command:read", "deploy:run", "deploy:read", "server:read", "command:create"] as never[] };
  const author = { userId: "author", roles: ["operator" as const], currentTeamId: "team_a", permissions: ["command:read", "server:read", "deploy:read"] as never[] };
  const rollbackRow = {
    id: "cmd-rb", title: "Rollback deployment: Web", command: "undo --token TOPSECRET", reason: "bad deploy", status: "COMPLETED",
    initiatedByType: "ASSISTANT", origin: "DEPLOYMENT_ROLLBACK", idempotencyKey: "deployment-rollback:rb1", requesterId: "peer", teamId: "team_a",
    createdAt: new Date("2026-11-30T00:00:00Z"), updatedAt: new Date("2026-11-30T00:00:00Z"),
    requester: { id: "peer", username: "peer", displayName: null }, scheduledTaskRuns: [], approvals: [], _count: { targets: 1 },
    targets: [{ id: "t1", status: "COMPLETED", server: { id: "srv1", name: "web-1", host: "10.0.0.1", port: 22, teamId: "team_a" } }],
    executionLogs: [],
  };
  const ownRow = { ...rollbackRow, id: "cmd-own", title: "Mine", command: "ls /srv", origin: "USER_UI", idempotencyKey: null };

  beforeEach(() => {
    h.prisma.deploymentRollbackRun.findMany.mockResolvedValue([
      { id: "rb1", commandRequestId: "cmd-rb", snapshot: { createdBy: "author" }, sourceRun: { createdBy: "author" } },
    ]);
  });

  it("resolves the body owner of a rollback to the snapshot author (null when untraceable)", async () => {
    const owners = await resolveCommandBodyOwners([
      rollbackRow as never, ownRow as never,
      { id: "cmd-lost", requesterId: "peer", origin: "DEPLOYMENT_ROLLBACK", idempotencyKey: "deployment-rollback:gone" },
    ]);
    expect(owners.get("cmd-rb")).toBe("author");
    expect(owners.get("cmd-own")).toBe("peer");
    expect(owners.get("cmd-lost")).toBeNull();
  });

  it("hides the text and the output from the teammate who started the rollback (detail)", async () => {
    h.prisma.commandRequest.findFirst.mockResolvedValue(rollbackRow);
    const detail = await getCommandRequestDetailForViewer(peer, "cmd-rb");
    expect(detail).toMatchObject({ command: "", commandHidden: true, executionLogs: [], latestLog: null });
    expect(detail!.targets[0]).toMatchObject({ stdout: null, stderr: null, exitCode: null });
    expect(JSON.stringify(detail)).not.toContain("TOPSECRET");
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("still shows the text to the deployment author", async () => {
    h.prisma.commandRequest.findFirst.mockResolvedValue(rollbackRow);
    h.prisma.commandTarget.findMany.mockResolvedValue([{ id: "t1", exitCode: 0 }]);
    const detail = await getCommandRequestDetailForViewer(author, "cmd-rb");
    expect(detail).toMatchObject({ command: "undo --token TOPSECRET", commandHidden: false });
  });

  it("hides the text in the command list too, while the viewer's own commands stay readable", async () => {
    h.prisma.commandRequest.findMany.mockImplementation(async ({ where }: { where: { AND: Array<Record<string, any>> } }) =>
      where.AND.some((clause) => clause.status?.in) ? [rollbackRow, ownRow] : []);
    h.prisma.commandRequest.count.mockResolvedValue(0);
    const page = await listCommandRequestPage(peer);
    const byId = new Map(page.requests.map((row) => [row.id, row]));
    expect(byId.get("cmd-rb")).toMatchObject({ command: "", commandHidden: true });
    expect(byId.get("cmd-own")).toMatchObject({ command: "ls /srv", commandHidden: false });
    expect(JSON.stringify(page)).not.toContain("TOPSECRET");
  });

  it("does not let the operation-task center inspect or re-run it either", async () => {
    for (const source of ["job", "downloadTask", "syncJob", "backupRecord", "deploymentRun"] as const) {
      h.prisma[source].findMany.mockResolvedValue([]);
      h.prisma[source].groupBy?.mockResolvedValue([]);
    }
    h.prisma.deploymentRun.count.mockResolvedValue(0);
    h.prisma.commandRequest.groupBy.mockResolvedValue([]);
    h.prisma.commandRequest.findMany.mockResolvedValue([{ ...rollbackRow, workerId: null, workerHeartbeatAt: null }]);
    const { tasks } = await listOperationTaskResult({ limit: 10 }, { ...peer, permissions: [...peer.permissions, "task:read"] as never[] });
    expect(tasks.find((task) => task.sourceId === "cmd-rb")).toMatchObject({ canInspectCommand: false, canRerunCommand: false });
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

/* ── 7. Masked tails never start inside a secret ─────────────────────────── */

describe("P2: output previews are masked before the tail is cut", () => {
  it("drops a secret value whose PASSWORD= name the cut left outside the window", () => {
    const window = "supersecretvalue1234567890\nnext line\nlast line";
    expect(maskedTailFromWindow(window, true, false, 1024)).toBe("\nnext line\nlast line");
    // The same text not cut keeps its (harmless) first line.
    expect(maskedTailFromWindow("plain first\nnext", false, false, 1024)).toBe("plain first\nnext");
  });

  it("drops the rest of a spaced assignment whose name was cut", () => {
    expect(maskedTailFromWindow("SWORD = hunter2hunter2 trailing words\nok", true, false, 1024)).toBe(" trailing words\nok");
    expect(maskedTailFromWindow("abc Bearer\nabcdefghijklmnopqrstuvwxyz0123\nok", true, false, 1024)).not.toContain("abcdefghijklmnop");
  });

  it("redacts a private key whose BEGIN line the cut dropped, through its END line", () => {
    const window = "AAAAB3NzaC1yc2EAAAADAQABAAABAQ\nMIIEpAIBAAKCAQEAsecretbody\n-----END RSA PRIVATE KEY-----\nafter";
    expect(maskedTailFromWindow(window, true, true, 1024)).toBe("[REDACTED PRIVATE KEY]\nafter");
    expect(maskedTailFromWindow("MIIEpAIBAAKCAQEAsecretbody\nmore", true, true, 1024)).toBe("[REDACTED PRIVATE KEY]");
  });

  it("masks whole windows and only then keeps the last characters", () => {
    const window = "x".repeat(50) + "\nAPI_KEY=abcdefghijklmnop\n" + "y".repeat(10);
    const tail = maskedTailFromWindow(window, false, false, 30)!;
    expect(tail.length).toBe(30);
    expect(tail).not.toContain("abcdefghijklmnop");
    expect(maskedTailFromWindow(null, true, true, 10)).toBeNull();
  });

  it("asks SQL for a bounded window with cut and inside-key flags and masks every row", async () => {
    const leaked = "hunter2hunter2hunter2 tail of the previous line\nuseful output";
    h.tailRows = [
      // What the old `right(stdout, n)` tail looked like: it began inside DB_PASSWORD=<value>.
      { id: "t1", stdout: leaked, stdout_cut: true, stdout_inside_key: false, stderr: "MIIEsecret\n-----END PRIVATE KEY-----\nerr", stderr_cut: true, stderr_inside_key: true },
    ];
    const tails = await fetchTargetOutputTails(["t1"], { userId: "u1", roles: ["admin"], currentTeamId: null }, 1024);
    const { text, values } = sqlText(h.prisma.$queryRaw.mock.calls[0]![0]);
    expect(text).toContain("right(v.txt");
    expect(text).toContain("CROSS JOIN LATERAL");
    expect(text).toMatch(/reverse\(left\(v\.txt/);
    expect(values).toContain(1024 + 2048);
    expect(tails.get("t1")).toEqual({
      stdout: " tail of the previous line\nuseful output", stderr: "[REDACTED PRIVATE KEY]\nerr",
      // A window SQL cut says so: the stored output began before it.
      stdoutTruncated: true, stderrTruncated: true,
    });
  });
});
