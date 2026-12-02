/**
 * Shard 2 (storage / files / WebDAV / uploads / media / shares) regression tests.
 *
 * 1. Storage node loaders must select the server's `origin` and `agentTokenHash`.
 *    resolveStorageSshCredentials derives the customer-host DNS pin from `origin`
 *    and binds Agent jobs to `agentTokenHash`; a private select without them
 *    dialled customer hosts unpinned (DNS-rebinding SSRF) and refused every
 *    Agent-only SFTP operation as an offline Agent (token hash compared to NULL).
 * 2. /api/storage/archive-download must forward `pinCustomerHost` to its SSH dial.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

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

vi.mock("@/lib/http/api-guard", () => ({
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

import { getSftpNodeConnection } from "@/lib/storage/sftp-node";
import { getSftpSyncNode } from "@/lib/storage/sftp-sync";
import { resolveStorageSshCredentials, type StorageSshCredentialNode } from "@/lib/storage/ssh-credentials";
import { GET as archiveDownload } from "@/app/api/storage/archive-download/route";

/** Apply a Prisma `select` to a full row, as the database would. */
function project(row: unknown, select: unknown): unknown {
  if (row === null || row === undefined || typeof row !== "object") return row;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(select as Record<string, unknown>)) {
    const field = (row as Record<string, unknown>)[key];
    if (value === true) out[key] = field;
    else if (value && typeof value === "object" && "select" in value) out[key] = project(field, (value as { select: unknown }).select);
  }
  return out;
}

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

const session = { userId: "u_1", roles: ["admin"] as never, currentTeamId: "team_1" };

describe("storage node loaders keep the SSH identity fields resolveStorageSshCredentials needs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.storageNode.findFirst.mockImplementation(async (args: { select: unknown }) => project(fullNodeRow(), args.select));
  });

  it("getSftpNodeConnection pins a customer host and binds Agent jobs to the server's token hash", async () => {
    const { credentials } = await getSftpNodeConnection("node_sftp", session);
    expect(credentials.pinCustomerHost).toBe(true);
    expect(credentials.agentServerId).toBe("srv_1");
    // Agent jobs are enqueued only where agentTokenHash equals this value: null never matches.
    expect(credentials.expectedIdentity?.tokenHash).toBe(AGENT_TOKEN_HASH);
  });

  it("getSftpSyncNode selects origin and agentTokenHash for the sync's credentials", async () => {
    const node = await getSftpSyncNode("node_sftp", session);
    expect(node).not.toBeNull();
    const credentials = resolveStorageSshCredentials(node as unknown as StorageSshCredentialNode);
    expect(credentials.pinCustomerHost).toBe(true);
    expect(credentials.expectedIdentity?.tokenHash).toBe(AGENT_TOKEN_HASH);
  });

  it("every in-shard SSH server projection that feeds resolveStorageSshCredentials selects origin and agentTokenHash", () => {
    const files = [
      "src/lib/storage/sftp-node.ts",
      "src/lib/storage/sftp-sync.ts",
      "src/lib/storage/sftp-stale-inventory.ts",
      "src/lib/storage/service-nodes.ts",
      "src/lib/storage/service-entries.ts",
      "src/lib/storage/file-versions.ts",
      "src/lib/media/service.ts",
      "src/app/api/files/[id]/thumbnail/route.ts",
      "src/app/api/storage/local/route.ts",
    ];
    for (const file of files) {
      const source = readFileSync(path.join(process.cwd(), file), "utf8");
      const projections = source.split(/sshKey: \{ select: SSH_KEY_CREDENTIAL_SELECT \}/).length - 1;
      expect(projections, file).toBeGreaterThan(0);
      expect(source.split(/\borigin: true\b/).length - 1, `${file} origin`).toBeGreaterThanOrEqual(projections);
      expect(source.split(/\bagentTokenHash: true\b/).length - 1, `${file} agentTokenHash`).toBeGreaterThanOrEqual(projections);
    }
  });
});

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
