import { describe, expect, it } from "vitest";
import { setupCommandService, mockPrisma } from "./service-fixture";
import { createCommandRequest } from "../service";

describe("command request targets and customer scope", () => {
  setupCommandService();

  it("normalizes duplicate command targets before creating approval/execution rows", async () => {
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_dedupe_1",
      status: "PENDING_APPROVAL",
      targets: [{ id: "target_srv_1" }, { id: "target_srv_2" }],
    });

    await createCommandRequest({
      title: "Run maintenance",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "assistant",
      serverIds: [" srv_1 ", "srv_1", "", "srv_2", " srv_2 "],
    }, undefined, undefined, undefined, { origin: "AI_CHAT" });

    expect(mockPrisma.commandRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          targets: {
            create: [
              { serverId: "srv_1", status: "PENDING_APPROVAL", dispatchOrder: 0 },
              { serverId: "srv_2", status: "PENDING_APPROVAL", dispatchOrder: 1 },
            ],
          },
        }),
      }),
    );
  });

  it("rejects command requests when target normalization leaves no servers", async () => {
    await expect(createCommandRequest({
      title: "Run maintenance",
      command: "uptime",
      requesterId: "u_1",
      submissionMode: "assistant",
      serverIds: ["", "   "],
    }, undefined, undefined, undefined, { origin: "AI_CHAT" })).rejects.toThrow("At least 1 target server must be selected");

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
  });

  it("quarantines null-team callers to null-team servers (no cross-team command exec)", async () => {
    // Scope-aware server mock: only return a server when the where-clause team
    // filter matches the server's own teamId (mirrors real Prisma behaviour).
    const serverTeam: Record<string, string | null> = { srv_team_a: "team-a" };
    mockPrisma.server.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: string[] }; teamId?: string | null } }) => {
        const ids = args?.where?.id?.in ?? [];
        const teamFilter = args?.where?.teamId;
        return ids
          .filter((id) => teamFilter === undefined || serverTeam[id] === teamFilter)
          .map((id) => ({
            id,
            enabled: true,
            onboardingStatus: "READY",
            managementMode: "SSH",
            agentLastSeenAt: null,
            connectionType: "PASSWORD",
            password: "x",
            sshKeyId: null,
            metricSnapshots: [{ isOnline: true, createdAt: new Date() }],
          }));
      },
    );

    // Null-team playbook worker path: no session, teamId null → must NOT reach
    // a team-A server. The scope collapses to { teamId: null }, which srv_team_a
    // (teamId "team-a") does not satisfy, so the target is out of scope.
    await expect(
      createCommandRequest({
        title: "Playbook step",
        command: "rm -rf /",
        requesterId: "u_attacker",
        submissionMode: "user",
        teamId: null,
        serverIds: ["srv_team_a"],
      }, undefined, undefined, undefined, { origin: "USER_UI" }),
    ).rejects.toThrow();

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
  });

  it("rejects create when session cannot see target servers (team IDOR)", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_in_scope" }]);

    await expect(
      createCommandRequest(
        {
          title: "Cross-team shell",
          command: "id",
          requesterId: "u_team_a",
          submissionMode: "user",
          serverIds: ["srv_in_scope", "srv_other_team"],
        },
        {
          userId: "u_team_a",
          roles: ["operator"],
          currentTeamId: "team_a",
        }, undefined, undefined, { origin: "USER_UI" },
      ),
    ).rejects.toThrow();

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
    expect(mockPrisma.server.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["srv_in_scope", "srv_other_team"] },
          AND: expect.arrayContaining([{ teamId: "team_a" }]),
        }),
      }),
    );
  });

  it("rejects system create with stamped teamId when targets are outside that team (playbook path)", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_in_team" }]);

    await expect(
      createCommandRequest({
        title: "Playbook cross-team",
        command: "id",
        requesterId: "u_playbook",
        submissionMode: "user",
        serverIds: ["srv_in_team", "srv_other_team"],
        teamId: "team_a",
      }, undefined, undefined, undefined, { origin: "PLAYBOOK" }),
    ).rejects.toThrow();

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
    expect(mockPrisma.server.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["srv_in_team", "srv_other_team"] },
          teamId: "team_a",
        }),
      }),
    );
  });

  it("refuses an internal request that names no origin, whatever its key says", async () => {
    // A playbook's request needs no approval: that must not follow from a key that only looks like a playbook's.
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null);
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_1", connectionType: "SSH_KEY", sshKeyId: "key_1", hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000" }]);
    await expect(createCommandRequest({
      title: "Reboot", command: "reboot", requesterId: "u_1", submissionMode: "user", serverIds: ["srv_1"], teamId: "team_a",
      idempotencyKey: "playbook:run-1:step:s1:a0",
    })).rejects.toThrow(/origin/);
    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
  });

  it("rejects command creation for a disabled target VPS", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([
      { id: "srv_disabled", enabled: false },
    ]);

    await expect(
      createCommandRequest(
        {
          title: "Must not run",
          command: "reboot",
          requesterId: "u_team_a",
          submissionMode: "user",
          serverIds: ["srv_disabled"],
        },
        {
          userId: "u_team_a",
          roles: ["operator"],
          currentTeamId: "team_a",
        }, undefined, undefined, { origin: "USER_UI" },
      ),
    ).rejects.toThrow(/已禁用|disabled/i);

    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
  });

  it("stamps CommandRequest.teamId from session and accepts in-scope servers", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_1", connectionType: "SSH_KEY", sshKeyId: "key_1", hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000" }]);
    mockPrisma.commandRequest.create.mockResolvedValue({
      id: "req_team_1",
      status: "PENDING_APPROVAL",
      teamId: "team_a",
      targets: [{ id: "t1" }],
    });

    await createCommandRequest(
      {
        title: "Scoped run",
        command: "uptime",
        requesterId: "u_team_a",
        submissionMode: "assistant",
        serverIds: ["srv_1"],
        teamId: "team_attacker_override",
      },
      {
        userId: "u_team_a",
        roles: ["operator"],
        currentTeamId: "team_a",
      }, undefined, undefined, { origin: "AI_CHAT" },
    );

    expect(mockPrisma.commandRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          teamId: "team_a",
        }),
      }),
    );
  });
});
