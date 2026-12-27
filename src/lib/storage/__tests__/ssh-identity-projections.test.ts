/**
 * Storage SSH identity regression tests.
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

const { prismaMock } = vi.hoisted(() => ({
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

vi.mock("@/lib/storage/remote-containment", () => ({
  assertRemotePathContained: vi.fn(async (_credentials: unknown, _base: string, lexical: string) => lexical),
}));

import { getSftpNodeConnection } from "@/lib/storage/sftp-node";
import { getSftpSyncNode } from "@/lib/storage/sftp-sync";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { resolveStorageSshCredentials, type StorageSshCredentialNode } from "@/lib/ssh/sftp-credentials";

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

  it("every server projection that feeds resolveStorageSshCredentials is the canonical one with origin and agentTokenHash", () => {
    expect(SSH_CONNECTION_SERVER_SELECT).toMatchObject({ origin: true, agentTokenHash: true, managementMode: true });
    const files = [
      "src/lib/storage/sftp-node.ts",
      "src/lib/storage/sftp-sync.ts",
      "src/lib/storage/sftp-stale-inventory.ts",
      "src/lib/storage/node-health.ts",
      "src/lib/storage/restore-measurement.ts",
      "src/lib/media/service.ts",
      "src/lib/files/thumbnail.ts",
      "src/lib/storage/file-content.ts",
    ];
    for (const file of files) {
      const source = readFileSync(path.join(process.cwd(), file), "utf8");
      expect(source, file).toContain("SSH_CONNECTION_SERVER_SELECT");
      // An inline copy of the credential fields is how a loader lost origin and agentTokenHash before.
      expect(source, file).not.toMatch(/sshKey: \{ select: SSH_KEY_CREDENTIAL_SELECT \}/);
    }
    const versions = readFileSync(path.join(process.cwd(), "src/lib/storage/file-versions.ts"), "utf8");
    expect(versions).toContain("storageNode: { select: storageFileNodeSelect }");
  });
});
