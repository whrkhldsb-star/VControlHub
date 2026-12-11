import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, connectArchiveSshMock } = vi.hoisted(() => ({
  prismaMock: {
    storageNode: { findFirst: vi.fn() },
    fileEntry: { findFirst: vi.fn(), findMany: vi.fn(async () => []) },
  },
  connectArchiveSshMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: (value: string) => value,
  decryptSshPrivateKey: (value: string) => value,
}));

vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: vi.fn(async (_request: Request, _options: unknown, handler: (ctx: unknown) => Promise<Response>) => {
    try {
      return await handler({ session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: "team_1" } });
    } catch (error) {
      const { apiCatch } = await import("@/lib/http/api-error");
      return apiCatch(error);
    }
  }),
}));

vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: vi.fn(async () => ({ allowed: true })),
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));

vi.mock("@/lib/storage/remote-containment", () => ({
  assertRemotePathContained: vi.fn(async (_credentials: unknown, _base: string, lexical: string) => lexical),
}));

vi.mock("@/lib/storage/archive-stream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/archive-stream")>()),
  connectArchiveSsh: connectArchiveSshMock,
}));
import { GET as archiveDownload } from "@/app/api/storage/archive-download/route";

const AGENT_TOKEN_HASH = "a".repeat(64);

function fullNodeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "node_sftp",
    name: "Customer SFTP",
    driver: "SFTP",
    basePath: "/srv/data",
    host: null,
    port: null,
    username: null,
    teamId: "team_1",
    hostKeySha256: null,
    serverId: "srv_1",
    healthStatus: "HEALTHY",
    lastHealthError: null,
    server: {
      id: "srv_1",
      teamId: "team_1",
      origin: "CUSTOMER",
      agentTokenHash: AGENT_TOKEN_HASH,
      host: "files.customer.example",
      port: 22,
      username: "deploy",
      connectionType: "SSH_KEY",
      managementMode: "AGENT",
      operatingSystem: "LINUX",
      password: null,
      hostKeySha256: "SHA256:serverpin",
      sshKey: null,
    },
    ...overrides,
  };
}

describe("/api/storage/archive-download SFTP dial", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectArchiveSshMock.mockRejectedValue(new Error("stop after dial"));
  });

  it("forwards the customer-host pin to the SSH connection", async () => {
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({
      id: "dir_1",
      name: "photos",
      relativePath: "photos",
      entryType: "DIRECTORY",
      mimeType: "inode/directory",
      storageNode: fullNodeRow({
        hostKeySha256: "SHA256:nodepin",
        server: {
          ...fullNodeRow().server,
          managementMode: "DIRECT",
          connectionType: "PASSWORD",
          password: "secret",
        },
      }),
    });

    const response = await archiveDownload(
      new Request("https://example.com/api/storage/archive-download?nodeId=node_sftp&path=photos"),
    );

    expect(connectArchiveSshMock).toHaveBeenCalledTimes(1);
    expect(connectArchiveSshMock).toHaveBeenCalledWith(expect.objectContaining({
      host: "files.customer.example",
      pinCustomerHost: true,
      enforceHostKeyPin: true,
    }));
    expect(response.status).toBe(502);
  });
});
