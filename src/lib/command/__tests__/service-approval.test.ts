import { describe, expect, it, vi } from "vitest";
import { setupCommandService, mockPrisma, spawnMock, sshCredentials } from "./service-fixture";
import {
  createCommandRequest,
  listCommandRequests,
  reviewCommandRequest,
  cancelCommandRequest,
} from "../service";

describe("command request visibility, approval and self-review", () => {
  setupCommandService();

  it("keeps user-authored approval requests pending without enqueueing execution", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_user_approval_1",
      status: "PENDING_APPROVAL",
      targets: [{ id: "target_approval_1" }],
    });

    const result = await createCommandRequest({
      title: "Restart nginx after review",
      command: "systemctl restart nginx",
      requesterId: "u_1",
      submissionMode: "user",
      approvalRequired: true,
      serverIds: ["srv_1"],
    }, undefined, undefined, undefined, { origin: "USER_UI" });

    expect(result.requiresApproval).toBe(true);
    expect(mockPrisma.commandRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          initiatedByType: "USER",
          status: "PENDING_APPROVAL",
        }),
      }),
    );
    expect(mockPrisma.commandTarget.updateMany).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("approves assistant request and enqueues execution without blocking review", async () => {
    mockPrisma.commandRequest.findFirst
      .mockResolvedValueOnce({ id: "req_assistant_1", status: "PENDING_APPROVAL", requesterId: "u_1", title: "Restart nginx" });
    mockPrisma.commandRequest.findUnique
      .mockResolvedValueOnce({ id: "req_assistant_1", targets: [{ id: "target_2" }] });
    mockPrisma.commandRequest.update
      .mockResolvedValueOnce({ id: "req_assistant_1", status: "APPROVED" })
      .mockResolvedValueOnce({ id: "req_assistant_1", status: "RUNNING" })
      .mockResolvedValueOnce({ id: "req_assistant_1", status: "COMPLETED" });
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ id: "req_assistant_1", status: "RUNNING" });
    mockPrisma.commandTarget.findMany.mockResolvedValue([
      {
        id: "target_2",
        server: {
          id: "srv_2",
          name: "sg-prod-1",
          host: "198.51.100.7",
          port: 22,
          username: "root",
          ...sshCredentials,
          hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000",
        },
        commandRequest: { command: "systemctl restart nginx" },
      },
    ]);

    const result = await reviewCommandRequest({
      commandRequestId: "req_assistant_1",
      approverId: "admin_1",
      approved: true,
      comment: "ok",
    });

    expect(result.status).toBe("RUNNING");
    expect(mockPrisma.commandApproval.create).toHaveBeenCalled();
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          commandRequestId: "req_assistant_1",
          status: "PENDING_APPROVAL",
        },
        data: { status: "APPROVED" },
      }),
    );
    expect(spawnMock).not.toHaveBeenCalled();
    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          commandRequestId: "req_assistant_1",
          summary: expect.stringMatching(/SSH|队列|queue/i),
        }),
      }),
    );

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    expect(mockPrisma.commandTarget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "target_2" }) }),
    );
  });

  it("does not report a committed approval as failed when enqueuing fails", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({ id: "req_approve_enqueue", status: "PENDING_APPROVAL", requesterId: "u_1", title: "Restart nginx" });
    // The approval claim commits; the enqueue claim after it fails.
    mockPrisma.commandRequest.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("connection reset"));
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValueOnce({ id: "req_approve_enqueue", status: "APPROVED" });

    await expect(reviewCommandRequest({
      commandRequestId: "req_approve_enqueue",
      approverId: "admin_1",
      approved: true,
      comment: "ok",
    })).resolves.toMatchObject({ id: "req_approve_enqueue", status: "APPROVED" });
  });

  it("rejects review when command is not pending approval", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValue({ id: "req_done_1", status: "COMPLETED" });

    await expect(
      reviewCommandRequest({
        commandRequestId: "req_done_1",
        approverId: "admin_1",
        approved: false,
        comment: "late review",
      }),
    ).rejects.toThrow("命令请求不在待审批状态");
  });

  it("denies approval when any target is outside the reviewer's live server read scope", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({ id: "req", requesterId: "author", teamId: "team", status: "PENDING_APPROVAL" });
    mockPrisma.commandRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    mockPrisma.commandTarget.findFirst.mockResolvedValueOnce({ id: "hidden" });
    await expect(reviewCommandRequest({ commandRequestId: "req", approverId: "reviewer", approved: true },
      { userId: "reviewer", roles: ["operator"], currentTeamId: "team" })).rejects.toMatchObject({ status: 403 });
    const guard = mockPrisma.commandRequest.updateMany.mock.calls[0]![0].where.targets.every.server;
    expect(JSON.stringify(guard)).toContain("canRead");
    expect(JSON.stringify(guard)).toContain("reviewer");
    expect(mockPrisma.commandApproval.create).not.toHaveBeenCalled();
  });

  it("limits cancellation and approval to the active customer", async () => {
    mockPrisma.commandRequest.findFirst.mockReset();
    mockPrisma.commandRequest.findFirst.mockResolvedValue(null);

    await expect(
      cancelCommandRequest({
        commandRequestId: "req_other_team",
        actorId: "u_team_a",
        session: { userId: "u_team_a", roles: ["operator"], currentTeamId: "team_a" },
      }),
    ).rejects.toThrow("命令请求不存在");

    expect(mockPrisma.commandRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "req_other_team",
          teamId: "team_a", team: { deletedAt: null },
        }),
      }),
    );

    mockPrisma.commandRequest.findFirst.mockResolvedValue(null);
    await expect(
      reviewCommandRequest(
        {
          commandRequestId: "req_other_team",
          approverId: "u_team_a",
          approved: true,
        },
        { userId: "u_team_a", roles: ["operator"], currentTeamId: "team_a" },
      ),
    ).rejects.toThrow("命令请求不存在");
  });

  it("lists every open request beside the newest history, so an old pending approval is not pushed out of the list", async () => {
    // The newest 100 requests of any status were the whole list: a scheduled task that needs approval fills that in
    // a day, and the older requests still waiting vanished from the page, the pending count and the batch tools.
    const row = (id: string, status: string, iso: string) => ({
      id, status, title: id, command: "uptime", reason: null, initiatedByType: "USER", requesterId: "u_1",
      createdAt: new Date(iso), updatedAt: new Date(iso), requester: { id: "u_1", username: "alice", displayName: null },
      approvals: [], targets: [], executionLogs: [], _count: { targets: 0 },
    });
    const oldPending = row("old-pending", "PENDING_APPROVAL", "2026-10-01T00:00:00Z");
    const newestDone = {
      ...row("newest-done", "COMPLETED", "2026-10-28T00:00:00Z"), teamId: "prior",
      targets: [{ id: "moved-target", status: "COMPLETED", executionChannel: "SSH", server: { id: "srv-moved", teamId: "next", name: "new owner", host: "example.invalid", port: 22 } }],
      executionLogs: [
        { id: "log-moved", serverId: "srv-moved", summary: "moved server details", createdAt: new Date("2026-10-28T00:01:00Z") },
        { id: "log-done", serverId: null, summary: "Request completed", createdAt: new Date("2026-10-28T00:00:00Z") },
      ],
    };
    mockPrisma.commandTarget.findMany.mockResolvedValueOnce([]);
    mockPrisma.commandRequest.findMany.mockReset();
    mockPrisma.commandRequest.findMany
      .mockResolvedValueOnce([oldPending, row("also-open", "RUNNING", "2026-10-27T00:00:00Z")])
      .mockResolvedValueOnce([newestDone, row("also-open", "RUNNING", "2026-10-27T00:00:00Z")]);

    const listed = await listCommandRequests();

    expect(listed.map((request) => request.id)).toEqual(["newest-done", "also-open", "old-pending"]);
    expect(listed[0]?.targetCount).toBe(1);
    expect(mockPrisma.commandRequest.findMany.mock.calls[0]![0].include).not.toHaveProperty("_count");
    expect(listed[0]?.targets[0]).toMatchObject({ id: "moved-target", server: null, executionChannel: "SSH" });
    expect(listed[0]?.targetSummary).toEqual(["moved-target · COMPLETED"]);
    expect(listed[0]?.executionLogs.map(log => log.summary)).toEqual(["Request completed"]);
    const openQuery = mockPrisma.commandRequest.findMany.mock.calls[0]![0];
    expect(JSON.stringify(openQuery.where)).toContain("PENDING_APPROVAL");
    expect(openQuery.take).toBeGreaterThan(100);
    expect(mockPrisma.commandRequest.findMany.mock.calls[1]![0].take).toBe(100);
  });

  it("does not fall back to demo command data when database is unavailable", async () => {
    const dbError = new Error("Can't reach database server");
    mockPrisma.commandRequest.findMany.mockRejectedValue(dbError);

    await expect(listCommandRequests()).rejects.toThrow("Can't reach database server");
  });

  it("rejects self-review when requester is the same as approver without team:manage", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_self",
      status: "PENDING_APPROVAL",
      requesterId: "u_1",
      title: "Self",
      teamId: "team_a",
    });
    await expect(
      reviewCommandRequest(
        {
          commandRequestId: "req_self",
          approverId: "u_1",
          approved: true,
          comment: "me",
        },
        { userId: "u_1", roles: ["operator"] as any, currentTeamId: "team_a" },
      ),
    ).rejects.toThrow(/自己|own command request/i);
    expect(mockPrisma.commandApproval.create).not.toHaveBeenCalled();
  });

  it("allows self-review for team:manage operators", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_admin_self",
      status: "PENDING_APPROVAL",
      requesterId: "admin_1",
      title: "Admin self",
      teamId: null,
    });
    mockPrisma.commandRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.commandRequest.findUniqueOrThrow.mockResolvedValueOnce({
      id: "req_admin_self",
      status: "APPROVED",
    });
    // enqueue path may call more mocks; skip full execution by mocking enqueue via findUnique
    mockPrisma.commandRequest.findUnique.mockResolvedValue({ id: "req_admin_self", targets: [] });
    await reviewCommandRequest(
      {
        commandRequestId: "req_admin_self",
        approverId: "admin_1",
        approved: true,
        comment: "solo ops",
      },
      { userId: "admin_1", roles: ["admin"] as any, currentTeamId: null },
    );
    expect(mockPrisma.commandApproval.create).toHaveBeenCalled();
  });

  it("rejects cancel by non-requester without approve permission", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_c",
      status: "PENDING_APPROVAL",
      requesterId: "u_owner",
      targets: [{ id: "t1", status: "PENDING_APPROVAL" }],
    });
    await expect(
      cancelCommandRequest({
        commandRequestId: "req_c",
        actorId: "u_other",
        session: { userId: "u_other", roles: ["viewer"] as any, currentTeamId: "team_a" },
      }),
    ).rejects.toThrow(/只能取消|only cancel/i);
    expect(mockPrisma.commandRequest.updateMany).not.toHaveBeenCalled();
  });
});
