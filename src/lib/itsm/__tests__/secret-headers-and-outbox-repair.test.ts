// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

describe("R10 behavioral integration checks", () => {
  it("B-P2-1: updateItsmConnection rejects webhookUrl change when secretHeaders exist and headers are omitted", async () => {
    vi.resetModules();
    const { decryptCredentials, encryptCredentials } = await import("@/lib/itsm/service-internals");
    const encryptedCreds = encryptCredentials({
      webhookUrl: "https://vendor.example/hook",
      secretHeaders: { Authorization: "Bearer super-secret-key" },
    });
    let savedRow: Record<string, unknown> = {
      id: "conn_1",
      name: "Vendor",
      provider: "generic_webhook",
      direction: "outbound",
      enabled: true,
      teamId: "team_1",
      config: { webhookConfigured: true, webhookHost: "vendor.example", secretHeaderNames: ["Authorization"] },
      credentialsEnc: encryptedCreds,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const updateManyMock = vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      savedRow = { ...savedRow, ...data };
      return { count: 1 };
    });
    vi.doMock("@/lib/db", () => {
      const prisma = {
        itsmConnection: {
          findFirst: vi.fn().mockImplementation(async () => savedRow),
          findUnique: vi.fn().mockImplementation(async () => savedRow),
          updateMany: updateManyMock,
        },
        // team_1 is live: not archived, and its row lock is granted.
        team: { findFirst: vi.fn().mockResolvedValue(null) },
        $queryRaw: vi.fn().mockResolvedValue([{ id: "team_1" }]),
        $transaction: (work: (tx: unknown) => unknown): unknown => work(prisma),
      };
      return { prisma };
    });

    const { updateItsmConnection } = await import("@/lib/itsm/service-connections");
    const { ValidationError } = await import("@/lib/errors");

    // Omitting headers while repointing webhookUrl must fail
    await expect(
      updateItsmConnection(
        "conn_1",
        { config: { webhookUrl: "https://attacker.example/steal" } },
        { userId: "u1", roles: ["admin"], currentTeamId: "team_1" },
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(updateManyMock).not.toHaveBeenCalled();

    // Explicitly clearing headers while changing webhookUrl succeeds and drops old secretHeaders
    await expect(
      updateItsmConnection(
        "conn_1",
        { config: { webhookUrl: "https://new-vendor.example/hook", headers: {} } },
        { userId: "u1", roles: ["admin"], currentTeamId: "team_1" },
      ),
    ).resolves.toBeDefined();
    expect(updateManyMock).toHaveBeenCalledTimes(1);
    const savedCreds = decryptCredentials(String(savedRow.credentialsEnc));
    expect(savedCreds.webhookUrl).toBe("https://new-vendor.example/hook");
    expect(savedCreds.secretHeaders).toBeUndefined();
  });
});
