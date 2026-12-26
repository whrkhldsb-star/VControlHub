import { describe, expect, it } from "vitest";
import { setupCommandService, mockPrisma } from "./service-fixture";
import { createCommandRequest } from "../service";

describe("command request replay and public idempotency keys", () => {
  setupCommandService();

  it("does not replay another team's command via shared idempotencyKey", async () => {
    mockPrisma.server.findMany.mockResolvedValueOnce([{ id: "srv_1", connectionType: "SSH_KEY", sshKeyId: "key_1", hostKeySha256: "SHA256:testpinnedhostkeyfingerprintvalue000000000" }]);
    // Scoped findFirst sees nothing for team_a even if the global key exists elsewhere.
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null);
    const uniqueError = Object.assign(new Error("Unique constraint failed on the fields: (`idempotencyKey`)"), {
      code: "P2002",
    });
    mockPrisma.commandRequest.create.mockRejectedValueOnce(uniqueError);
    // After P2002, second scoped lookup still finds nothing → ValidationError, not foreign row.
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null);

    await expect(
      createCommandRequest(
        {
          title: "Replay attack",
          command: "cat /etc/shadow",
          requesterId: "u_team_a",
          submissionMode: "assistant",
          serverIds: ["srv_1"],
          idempotencyKey: "playbook:shared-key",
        },
        {
          userId: "u_team_a",
          roles: ["operator"],
          currentTeamId: "team_a",
        }, undefined, undefined, { origin: "PLAYBOOK" },
      ),
    ).rejects.toThrow(/Idempotency|幂等/);

    // The customer scope quarantines null-team rows: an operator scoped to
    // team_a replays only team_a's requests, never shared/null-team ones.
    expect(mockPrisma.commandRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          idempotencyKey: "playbook:shared-key",
          teamId: "team_a", requesterId: "u_team_a",
        }),
      }),
    );
  });

  it("replays same-team idempotencyKey without creating a second request", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce({
      id: "req_existing",
      status: "PENDING_APPROVAL",
      teamId: "team_a",
      command: "uptime",
      targets: [{ serverId: "srv_1" }],
    });
    mockPrisma.commandTarget.findMany.mockResolvedValueOnce([]);

    const result = await createCommandRequest(
      {
        title: "Replay same team",
        command: "uptime",
        requesterId: "u_team_a",
        submissionMode: "assistant",
        serverIds: ["srv_1"],
        idempotencyKey: "playbook:team-a-key",
      },
      {
        userId: "u_team_a",
        roles: ["operator"],
        currentTeamId: "team_a",
      }, undefined, undefined, { origin: "PLAYBOOK" },
    );

    expect(result.targets).toEqual([]);
    expect(mockPrisma.commandTarget.findMany).toHaveBeenCalledWith({
      where: { commandRequestId: "req_existing", server: { AND: [
        { teamId: "team_a" }, expect.objectContaining({ AND: expect.any(Array) }),
      ] } },
      select: { id: true, serverId: true, status: true, dispatchOrder: true, skipReason: true },
      orderBy: [{ dispatchOrder: "asc" }, { id: "asc" }],
    });
    expect(result.id).toBe("req_existing");
    expect(result.requiresApproval).toBe(true);
    expect(mockPrisma.commandRequest.create).not.toHaveBeenCalled();
    expect(mockPrisma.server.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["different body", "old command", ["srv_a", "srv_b"]],
    ["different targets", "uptime", ["srv_a", "srv_c"]],
  ] as const)("returns conflict on replay with %s, including after a concurrent insert", async (_scenario, command, servers) => {
    const input = { title: "Replay", command: "uptime", requesterId: "user", teamId: "team_a", submissionMode: "assistant" as const, serverIds: ["srv_b", "srv_a"], idempotencyKey: "key" };
    const existing = { id: "req", command, status: "PENDING_APPROVAL", targets: servers.map(serverId => ({ serverId })) };
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(existing);
    await expect(createCommandRequest(input, undefined, undefined, undefined, { origin: "AI_CHAT" })).rejects.toMatchObject({ status: 409 });
    mockPrisma.commandRequest.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    mockPrisma.commandRequest.create.mockRejectedValueOnce(Object.assign(new Error("concurrent insert"), { code: "P2002" }));
    await expect(createCommandRequest(input, undefined, undefined, undefined, { origin: "AI_CHAT" })).rejects.toMatchObject({ status: 409 });
  });

  it("looks a public key up only in its namespaced form, never as the client sent it", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValue(null);
    mockPrisma.commandRequest.create.mockResolvedValue({ id: "new", status: "PENDING_APPROVAL", targets: [] });
    await createCommandRequest({
      title: "Check", command: "uptime", requesterId: "user", submissionMode: "assistant", serverIds: ["srv"], idempotencyKey: "ai-hosted-action:check",
    }, { userId: "user", roles: ["operator"], currentTeamId: "team" }, "api");
    const lookups = mockPrisma.commandRequest.findFirst.mock.calls.map(([args]) => args.where.idempotencyKey);
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every(key => /^api:[a-f0-9]{64}$/.test(key))).toBe(true);
  });

  it("gives public submissions separate keys per team and requester, including automation-shaped inputs", async () => {
    mockPrisma.commandRequest.findFirst.mockResolvedValue(null);
    mockPrisma.commandRequest.create.mockResolvedValue({ id: "new", status: "PENDING_APPROVAL", targets: [] });
    for (const [requesterId, currentTeamId] of [["a", "one"], ["b", "one"], ["a", "two"]] as const) {
      await createCommandRequest({
        title: "Check", command: "uptime", submissionMode: "assistant", requesterId, serverIds: ["server"], idempotencyKey: "scheduled-task:fixture:slot",
      }, { userId: requesterId, roles: ["operator"], currentTeamId }, "api");
    }
    const keys = mockPrisma.commandRequest.create.mock.calls.map(([args]) => args.data.idempotencyKey);
    expect(new Set(keys).size).toBe(3);
    expect(keys.every(key => /^api:[a-f0-9]{64}$/.test(key))).toBe(true);
  });
});
