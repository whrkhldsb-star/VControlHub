import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  auditUserActionMock,
  execRemoteCommandMock,
  buildSshParamsFromServerMock,
  decryptServerPasswordMock,
  decryptSshPrivateKeyMock,
  serverFindUniqueMock,
  getStorageFileNodeMock,
} = vi.hoisted(() => ({
  auditUserActionMock: vi.fn(),
  execRemoteCommandMock: vi.fn(),
  buildSshParamsFromServerMock: vi.fn(),
  decryptServerPasswordMock: vi.fn((value: string) => `decrypted-password:${value}`),
  decryptSshPrivateKeyMock: vi.fn((value: string) => `decrypted-key:${value}`),
  serverFindUniqueMock: vi.fn(),
  getStorageFileNodeMock: vi.fn(),
}));

vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: vi.fn(async () => ({
    userId: "u1",
    username: "admin",
    roles: ["admin"],
  })),
  isSessionPayload: (value: unknown) =>
    Boolean(value && typeof value === "object" && value !== null && "userId" in value),
}));

vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn(() => true),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    server: { findUnique: serverFindUniqueMock },
  },
}));

vi.mock("@/lib/storage/file-content", () => ({ getStorageFileNode: getStorageFileNodeMock }));

vi.mock("@/lib/ssh/client", () => ({
  execRemoteCommand: execRemoteCommandMock,
  buildSshParamsFromServer: buildSshParamsFromServerMock,
}));

vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: decryptServerPasswordMock,
  decryptSshPrivateKey: decryptSshPrivateKeyMock,
}));

vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: auditUserActionMock }));

import { POST } from "../route";

const session = { userId: "u1", username: "admin", roles: ["admin"] };
const params = { params: Promise.resolve({ id: "srv_1" }) };

function request(body: unknown) {
  return new Request("http://local/api/servers/srv_1/reload", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

function mockServer(overrides: Partial<{
  id: string;
  host: string;
  port: number;
  username: string;
  password: string | null;
  sshKey: { privateKey: string } | null;
  osDialect: string | null;
  operatingSystem: string;
}> = {}) {
  serverFindUniqueMock.mockResolvedValue({
    id: "srv_1",
    host: "203.0.113.10",
    port: 22,
    username: "root",
    password: null,
    sshKey: { privateKey: "PRIVATE_KEY_BLOB" },
    osDialect: null, // null = not detected, defaults to Debian/systemd
    teamId: null, // team scope: unassigned server visible to all
    ...overrides,
  });
  buildSshParamsFromServerMock.mockResolvedValueOnce({
    host: overrides.host ?? "203.0.113.10",
    port: overrides.port ?? 22,
    username: overrides.username ?? "root",
    privateKey: "decrypted-key:PRIVATE_KEY_BLOB",
    password: null,
  });
}

describe("POST /api/servers/[id]/reload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auditUserActionMock.mockReset();
    execRemoteCommandMock.mockReset();
    buildSshParamsFromServerMock.mockReset();
    decryptServerPasswordMock.mockClear();
    decryptSshPrivateKeyMock.mockClear();
    serverFindUniqueMock.mockReset();
  });

  it.each([{ host: "203.0.113.11" }, { port: 2222 }, { serverId: "srv_2" }])("refuses to reload systemd after a storage endpoint change %o", async (change) => {
    mockServer();
    getStorageFileNodeMock.mockResolvedValueOnce({ id: "node_1", serverId: "srv_1", driver: "SFTP", teamId: null, ...change });
    const response = await POST(request({ kind: "systemd", unit: "nginx", storageNodeId: "node_1" }), params);
    expect(response.status).toBe(404);
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
  });

  it("runs systemctl reload <unit> over SSH and returns success", async () => {
    mockServer();
    execRemoteCommandMock.mockResolvedValueOnce({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });

    const response = await POST(request({ kind: "systemd", unit: "nginx" }), params);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      exitCode: 0,
      // dialect-aware command uses serviceCommand() — systemd reload with restart fallback
      command: expect.stringContaining("systemctl reload -- nginx.service"),
    });
    expect(execRemoteCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.113.10",
        port: 22,
        username: "root",
        command: expect.stringContaining("systemctl reload -- nginx.service"),
        timeout: 30_000,
      }),
    );
    expect(auditUserActionMock).toHaveBeenCalledWith(
      session.userId,
      "server.reload_ok",
      expect.objectContaining({ serverId: "srv_1", kind: "systemd", unit: "nginx" }),
      "INFO",
      null,
    );
  });

  // systemctl and docker compose are run as written: on a Windows node the shell answered that it does
  // not know them, reported as a failed reload of a unit that node never had.
  it.each([
    { kind: "systemd", unit: "nginx" },
    { kind: "compose", projectDir: "/srv/app" },
  ])("refuses a Windows node before running anything ($kind)", async (body) => {
    mockServer({ operatingSystem: "WINDOWS" });

    const response = await POST(request(body), params);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "此操作仅支持 Linux 服务器" });
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
    expect(buildSshParamsFromServerMock).not.toHaveBeenCalled();
  });

  it("returns success=false when remote exit code is non-zero without 5xx", async () => {
    mockServer();
    execRemoteCommandMock.mockResolvedValueOnce({
      stdout: "",
      stderr: "Job for nginx.service failed because the unit has a bad config",
      exitCode: 1,
    });

    const response = await POST(request({ kind: "systemd", unit: "nginx" }), params);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      exitCode: 1,
      stderr: expect.stringContaining("bad config"),
    });
    expect(auditUserActionMock).toHaveBeenCalledWith(
      session.userId,
      "server.reload_failed",
      expect.objectContaining({ serverId: "srv_1", kind: "systemd", unit: "nginx", exitCode: 1 }),
      "WARNING",
      null,
    );
  });

  it("rejects unit names with shell metacharacters via zod validation", async () => {
    const response = await POST(
      request({ kind: "systemd", unit: "nginx; rm -rf /" }),
      params,
    );

    expect(response.status).toBe(400);
    expect(serverFindUniqueMock).not.toHaveBeenCalled();
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
    expect(auditUserActionMock).not.toHaveBeenCalled();
  });

  it("returns 404 when the server does not exist", async () => {
    serverFindUniqueMock.mockResolvedValueOnce(null);

    const response = await POST(request({ kind: "systemd", unit: "nginx" }), params);

    expect(response.status).toBe(404);
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
  });

  it("refuses a disabled server after checking the caller's team access", async () => {
    serverFindUniqueMock.mockResolvedValueOnce({ id: "srv_1", teamId: null }).mockResolvedValueOnce(null);
    const response = await POST(request({ kind: "systemd", unit: "nginx" }), params);
    expect(response.status).toBe(404);
    expect(serverFindUniqueMock).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: "srv_1", teamId: null, enabled: true } }));
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
  });

  it("returns 502 with audit error when the remote exec raises", async () => {
    mockServer();
    execRemoteCommandMock.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));

    const response = await POST(request({ kind: "systemd", unit: "nginx" }), params);

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("ETIMEDOUT"),
    });
    expect(auditUserActionMock).toHaveBeenCalledWith(
      session.userId,
      "server.reload_error",
      expect.objectContaining({ serverId: "srv_1", kind: "systemd", unit: "nginx" }),
      "CRITICAL",
      null,
    );
  });

  it("builds docker compose command with projectDir and optional service for compose kind", async () => {
    mockServer();
    execRemoteCommandMock.mockResolvedValueOnce({
      stdout: "Container app-1  Started",
      stderr: "",
      exitCode: 0,
    });

    const response = await POST(
      request({
        kind: "compose",
        projectDir: "/opt/myapp",
        service: "web",
      }),
      params,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      exitCode: 0,
      command: expect.stringContaining("cd /opt/myapp && docker compose up -d -- 'web'"),
    });
    expect(execRemoteCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.stringContaining("cd /opt/myapp && docker compose up -d -- 'web'"),
        timeout: 120_000,
      }),
    );
  });
  it("runs compose in the folder of the compose file as the storage node sees it, not in a path made from the relative one", async () => {
    // A node's paths are relative to its root (/root/drive for the node of a server): "stack/compose.yaml" is
    // /root/drive/stack/compose.yaml, never /stack.
    mockServer();
    getStorageFileNodeMock.mockResolvedValue({ id: "node_1", serverId: "srv_1", teamId: null, driver: "SFTP", basePath: "/root/drive" });
    execRemoteCommandMock.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });

    const response = await POST(request({ kind: "compose", composeFile: { storageNodeId: "node_1", relativePath: "stack/compose.yaml" } }), params);

    expect(response.status).toBe(200);
    expect(execRemoteCommandMock).toHaveBeenCalledWith(expect.objectContaining({ command: "cd /root/drive/stack && docker compose -f '/root/drive/stack/compose.yaml' up -d" }));
  });

  it("quotes a folder with spaces, and refuses a node that is not this server's", async () => {
    mockServer();
    getStorageFileNodeMock.mockResolvedValueOnce({ id: "node_1", serverId: "srv_1", teamId: null, driver: "SFTP", basePath: "/root/my drive" });
    execRemoteCommandMock.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });
    await POST(request({ kind: "compose", composeFile: { storageNodeId: "node_1", relativePath: "a b/compose.yaml" } }), params);
    expect(execRemoteCommandMock).toHaveBeenLastCalledWith(expect.objectContaining({ command: "cd -- '/root/my drive/a b' && docker compose -f '/root/my drive/a b/compose.yaml' up -d" }));

    execRemoteCommandMock.mockClear();
    getStorageFileNodeMock.mockResolvedValueOnce({ id: "node_2", serverId: "another_server", teamId: null, driver: "SFTP", basePath: "/root/drive" });
    const refused = await POST(request({ kind: "compose", composeFile: { storageNodeId: "node_2", relativePath: "x/compose.yaml" } }), params);
    expect(refused.status).toBe(404);
    expect(execRemoteCommandMock).not.toHaveBeenCalled();

    const missing = await POST(request({ kind: "compose" }), params);
    expect(missing.status).toBe(400);
  });
});
