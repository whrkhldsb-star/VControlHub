import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ auditUserAction: vi.fn(), auditSystemAction: vi.fn(), findMany: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction, auditSystemAction: mocks.auditSystemAction }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany: mocks.findMany } } }));

import { commandSubmissionDetail, recordPlatformSubmission } from "../submission-record";
import { posixTemplateCommand } from "../template-command";

const command = { id: "c1", title: "定时任务：清理", command: "rm -rf /srv/old", status: "APPROVED", riskLevel: "high" as const, requiresApproval: false };
const filed = { origin: "SCHEDULED_TASK" as const, requesterId: "author", teamId: "team", serverIds: ["s2", "s1"], submissionMode: "user" };

describe("[R4-2] the audit record of a filed command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([{ id: "s1", name: "web-1" }, { id: "s2", name: "db-1" }]);
  });

  it("says who ran what, where: the servers by name in the command's order, and the command as typed, masked", async () => {
    expect(await commandSubmissionDetail(command, filed.serverIds, "user")).toEqual({
      commandRequestId: "c1", title: "定时任务：清理", status: "APPROVED", riskLevel: "high", serverNames: ["db-1", "web-1"],
      command: "rm -rf /srv/old", targetCount: 2, requiresApproval: false, submissionMode: "user",
    });
    // A title that repeats the command is left to the command's own field, which readers may not all see.
    expect(await commandSubmissionDetail({ ...command, title: "rm -rf /srv/old" }, [], "user")).toMatchObject({ titleHidden: true });
    const templated = posixTemplateCommand('DB_PASSWORD="${VCH_DEPLOY_VALUE_1}" ./migrate', ["hunter2secret"], "VCH_DEPLOY_VALUE_");
    const detail = await commandSubmissionDetail({ ...command, command: templated }, [], "user");
    expect(detail.command).toMatch(/^DB_PASSWORD=/);
    expect(detail.command).not.toContain("hunter2secret");
    expect(detail.command).not.toContain("VCH_DEPLOY_VALUE_");
  });

  it("records what the platform files by itself when it is of high or critical risk, and says where it came from", async () => {
    await recordPlatformSubmission(command, filed);
    expect(mocks.auditSystemAction).toHaveBeenCalledExactlyOnceWith("command.submit",
      expect.objectContaining({ commandRequestId: "c1", origin: "SCHEDULED_TASK", requesterId: "author", serverNames: ["db-1", "web-1"] }), "WARNING", "team");
    await recordPlatformSubmission({ ...command, riskLevel: "critical" }, { ...filed, origin: "PLAYBOOK" });
    expect(mocks.auditSystemAction).toHaveBeenLastCalledWith("command.submit", expect.objectContaining({ origin: "PLAYBOOK" }), "CRITICAL", "team");
    // A deployment or an approved suggestion of the assistant is the act of whoever started it.
    for (const origin of ["DEPLOYMENT", "DEPLOYMENT_ROLLBACK", "AI_CHAT"] as const) await recordPlatformSubmission(command, { ...filed, origin });
    expect(mocks.auditUserAction.mock.calls.map(([actor, action, detail, severity]) => [actor, action, detail.origin, severity]))
      .toEqual(["DEPLOYMENT", "DEPLOYMENT_ROLLBACK", "AI_CHAT"].map((origin) => ["author", "command.submit", origin, "WARNING"]));
  });

  it("leaves an ordinary command of a schedule to the record of its run", async () => {
    for (const riskLevel of ["low", "medium"] as const) await recordPlatformSubmission({ ...command, command: "uptime", riskLevel }, filed);
    expect(mocks.auditSystemAction).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });
});
