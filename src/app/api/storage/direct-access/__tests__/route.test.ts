import { beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";

const { requireApiPermissionMock, assertStorageAccessMock, prismaMock } =
  vi.hoisted(() => ({
    requireApiPermissionMock: vi.fn(),
    assertStorageAccessMock: vi.fn(),
    prismaMock: {
      storageNode: {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
      },
      // Not in the recycle bin unless a test says otherwise.
      fileEntry: {
        findFirst: vi.fn(async (): Promise<{ isDeleted: boolean } | null> => null),
      },
    },
  }));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn().mockResolvedValue([{ address: "203.0.113.10", family: 4 }]),
  default: { lookup: vi.fn().mockResolvedValue([{ address: "203.0.113.10", family: 4 }]) },
}));

// The AUTO health probe goes through the pinned dispatcher in production;
// here it delegates to the stubbed global fetch like before.
vi.mock("@/lib/security/pinned-fetch", () => ({
  fetchWithPinnedDns: (url: string | URL, init?: RequestInit) => globalThis.fetch(url, init),
}));

import { DELETE, GET, POST } from "../route";

function directNode(overrides: Record<string, unknown> = {}) {
  return {
    basePath: "/data/file",
    driver: "SFTP",
    directAccessMode: "PROXY",
    publicBaseUrl: null,
    directAccessExpiresSeconds: 300,
    ...overrides,
  };
}

describe("/api/storage/direct-access", () => {
  process.env.STORAGE_DIRECT_ACCESS_SECRET = "test-secret";

  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { headers: { "X-VCH-File-Access": "linux-file-v1" } })));
  });

  it("returns 403 when the session lacks storage read permission", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "缺少权限" }), { status: 403 }),
    );

    const response = await POST(
      new Request("https://example.com/api/storage/direct-access", {
        method: "POST",
        body: JSON.stringify({
          nodeId: "node_1",
          relativePath: "movies/demo.mp4",
        }),
      }),
    );

    expect(response.status).toBe(403);
    expect(prismaMock.storageNode.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.storageNode.findFirst).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ error: "缺少权限" });
  });

  it("returns 400 when required parameters are missing", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });

    const response = await POST(
      new Request("https://example.com/api/storage/direct-access", {
        method: "POST",
        body: JSON.stringify({ nodeId: "node_1" }),
      }),
    );

    expect(response.status).toBe(400);
    expect(prismaMock.storageNode.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.storageNode.findFirst).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      code: "VALIDATION_FAILED",
      error: expect.stringContaining("relativePath"),
    });
  });

  it("returns 404 when the storage node does not exist", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(null);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(null);

    const response = await POST(
      new Request("https://example.com/api/storage/direct-access", {
        method: "POST",
        body: JSON.stringify({
          nodeId: "missing_node",
          relativePath: "movies/demo.mp4",
        }),
      }),
    );

    expect(response.status).toBe(404);
    expect(prismaMock.storageNode.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.storageNode.findFirst).toHaveBeenCalledWith({
      where: { id: "missing_node", team: { isNot: { deletedAt: { not: null } } } },
      select: {
        basePath: true,
        driver: true,
        directAccessMode: true,
        publicBaseUrl: true,
        directAccessExpiresSeconds: true,
        serverId: true,
        teamId: true,
        host: true,
        port: true,
        username: true,
        hostKeySha256: true,
        server: { select: { enabled: true, directGatewayKeyVersion: true, operatingSystem: true, teamId: true, host: true, port: true, username: true, hostKeySha256: true, publicUrl: true } },
      },
    });
    await expect(response.json()).resolves.toMatchObject({
      error: "Storage node not found",
    });
  });

  it("returns 400 when the target path is the storage root", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(directNode());
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(directNode());

    const response = await POST(
      new Request("https://example.com/api/storage/direct-access", {
        method: "POST",
        body: JSON.stringify({ nodeId: "node_1", relativePath: "/" }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Requested path exceeds storage node root directory",
    });
  });

  it("returns managed SFTP fallback when node is configured for proxy mode", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(
      directNode({
        directAccessMode: "PROXY",
        publicBaseUrl: "https://cdn.example.com/media",
      }),
    );
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(
      directNode({
        directAccessMode: "PROXY",
        publicBaseUrl: "https://cdn.example.com/media",
      }),
    );

    const response = await POST(
      new Request("https://example.com/api/storage/direct-access", {
        method: "POST",
        body: JSON.stringify({
          nodeId: "node_1",
          relativePath: "movies/demo file.mp4",
        }),
      }),
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({ mode: "managed-download" });
    expect(payload.fallbackUrl).toBe(
      "/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo+file.mp4",
    );
  });

  it("points a local or WebDAV node at the download route that serves it", async () => {
    // The fallback was the SFTP download route for every driver, which answers "not an SFTP node" for these two.
    for (const [driver, expected] of [
      ["LOCAL", "/api/storage/local?nodeId=node_1&path=docs%2Freport+2026.pdf"],
      ["WEBDAV", "/api/storage/webdav-download?nodeId=node_1&path=docs%2Freport+2026.pdf"],
    ] as const) {
      vi.clearAllMocks();
      requireApiPermissionMock.mockResolvedValue({ session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null } });
      assertStorageAccessMock.mockResolvedValue({ allowed: true });
      prismaMock.storageNode.findFirst.mockResolvedValue(directNode({ driver, basePath: driver === "LOCAL" ? "/srv/files" : "" }));

      // GET only: the POST form shares this file's upload rate limit with the tests around it.
      const opened = await GET(new Request("https://example.com/api/storage/direct-access?nodeId=node_1&path=docs%2Freport+2026.pdf"));
      expect(opened.status).toBe(302);
      expect(opened.headers.get("location")).toBe(expected);

      const downloaded = await GET(new Request("https://example.com/api/storage/direct-access?nodeId=node_1&path=docs%2Freport+2026.pdf&download=1"));
      expect(downloaded.headers.get("location")).toBe(`${expected}&download=1`);
    }
  });

  it("returns a short-lived signed storage-server URL when direct mode is enabled", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(
      directNode({
        directAccessMode: "DIRECT",
        publicBaseUrl: "https://cdn.example.com/media/",
        directAccessExpiresSeconds: 600,
      }),
    );
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(
      directNode({
        directAccessMode: "DIRECT",
        publicBaseUrl: "https://cdn.example.com/media/",
        directAccessExpiresSeconds: 600,
      }),
    );

    const response = await POST(
      new Request("https://example.com/api/storage/direct-access", {
        method: "POST",
        body: JSON.stringify({
          nodeId: "node_1",
          relativePath: "movies/demo file.mp4",
        }),
      }),
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.mode).toBe("direct-url");
    expect(payload.url).toMatch(
      /^https:\/\/cdn\.example\.com\/media\/movies\/demo%20file\.mp4\?expires=\d+&signature=[a-f0-9]{64}$/,
    );
    expect(payload.fallbackUrl).toBe(
      "/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo+file.mp4",
    );
  });

  it("signs no link to a file in the recycle bin, whose bytes are still at its path", async () => {
    // The managed download refuses a deleted file; a signed direct link served it.
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    const node = directNode({ directAccessMode: "DIRECT", publicBaseUrl: "https://cdn.example.com/media/" });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
    prismaMock.fileEntry.findFirst.mockResolvedValueOnce({ isDeleted: true });

    const response = await POST(
      new Request("https://example.com/api/storage/direct-access", {
        method: "POST",
        body: JSON.stringify({ nodeId: "node_1", relativePath: "movies/deleted.mp4" }),
      }),
    );

    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain("signature=");
    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { storageNodeId: "node_1", isDeleted: true, relativePath: { in: ["movies", "movies/deleted.mp4"] } },
    }));
  });

  it("fails closed instead of redirecting when stored direct base URL is private", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(
      directNode({
        directAccessMode: "DIRECT",
        publicBaseUrl: "http://127.0.0.1:31888/files",
      }),
    );
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(
      directNode({
        directAccessMode: "DIRECT",
        publicBaseUrl: "http://127.0.0.1:31888/files",
      }),
    );

    const response = await GET(
      new Request(
        "https://app.example.com/api/storage/direct-access?nodeId=node_1&path=movies%2Fdemo.mp4",
      ),
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("location")).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      mode: "managed-download",
      fallbackUrl: "/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo.mp4",
    });
  });

  it("falls back to managed SFTP when auto mode lacks a public base URL", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(
      directNode({ directAccessMode: "AUTO" }),
    );
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(
      directNode({ directAccessMode: "AUTO" }),
    );

    const response = await POST(
      new Request("https://example.com/api/storage/direct-access", {
        method: "POST",
        body: JSON.stringify({
          nodeId: "node_1",
          relativePath: "movies/demo.mp4",
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      mode: "managed-download",
    });
  });

  it("redirects GET requests to the generated storage-server URL for file-list links after the Linux gateway confirms the signed file", async () => {
    vi.clearAllMocks();
    const cancel = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 200, headers: { "X-VCH-File-Access": "linux-file-v1" } }));
    vi.stubGlobal("fetch", fetchMock);
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(
      directNode({
        directAccessMode: "AUTO",
        publicBaseUrl: "https://cdn.example.com/media",
        directAccessExpiresSeconds: 600,
      }),
    );
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(
      directNode({
        directAccessMode: "AUTO",
        publicBaseUrl: "https://cdn.example.com/media",
        directAccessExpiresSeconds: 600,
      }),
    );

    const response = await GET(
      new Request(
        "https://app.example.com/api/storage/direct-access?nodeId=node_1&path=movies%2Fdemo%20file.mp4",
      ),
    );

    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location).toMatch(
      /^https:\/\/cdn\.example\.com\/media\/movies\/demo%20file\.mp4\?expires=\d+&signature=[a-f0-9]{64}$/,
    );
    const redirectedUrl = new URL(location);
    const expires = redirectedUrl.searchParams.get("expires") ?? "";
    const expectedSignature = crypto
      .createHmac("sha256", "test-secret")
      .update(`linux-file-v1\0/data/file/movies/demo file.mp4\0${expires}`)
      .digest("hex");
    expect(redirectedUrl.searchParams.get("signature")).toBe(expectedSignature);
    expect(fetchMock).toHaveBeenCalledWith(redirectedUrl, expect.objectContaining({ method: "HEAD", redirect: "manual" }));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("uses the configured key for a gateway that confirms the path-bound file request", async () => {
    // Administrators can also configure a gateway with the shared key. Its probe
    // must confirm the path-bound protocol before the signed URL is returned.
    const { deriveDirectGatewayServerKey } = await import("@/lib/server/direct-gateway-key");
    const sign = async (server: { directGatewayKeyVersion: number } | null) => {
      vi.clearAllMocks();
      requireApiPermissionMock.mockResolvedValueOnce({
        session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
      });
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      const node = directNode({ directAccessMode: "DIRECT", publicBaseUrl: "https://cdn.example.com/media", serverId: server ? "srv_1" : null, server });
      prismaMock.storageNode.findUnique.mockResolvedValueOnce(node);
      prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
      const response = await GET(
        new Request("https://app.example.com/api/storage/direct-access?nodeId=node_1&path=movies%2Fdemo.mp4"),
      );
      expect(response.status).toBe(302);
      const url = new URL(response.headers.get("location") ?? "");
      return { expires: url.searchParams.get("expires") ?? "", signature: url.searchParams.get("signature") };
    };
    const signedWith = (key: string, expires: string) =>
      crypto.createHmac("sha256", key).update(`linux-file-v1\0/data/file/movies/demo.mp4\0${expires}`).digest("hex");

    const perServer = await sign({ directGatewayKeyVersion: 2 });
    expect(perServer.signature).toBe(signedWith(deriveDirectGatewayServerKey("test-secret", "srv_1"), perServer.expires));
    expect(perServer.signature).not.toBe(signedWith("test-secret", perServer.expires));

    const older = await sign({ directGatewayKeyVersion: 1 });
    expect(older.signature).toBe(signedWith("test-secret", older.expires));
    const noServer = await sign(null);
    expect(noServer.signature).toBe(signedWith("test-secret", noServer.expires));
  });

  it.each([{ host: "storage-elsewhere" }, { port: 2222 }, { teamId: "former-owner" }])("falls back to SFTP for a node with an independent endpoint %o", async (override) => {
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(directNode({
      directAccessMode: "DIRECT", publicBaseUrl: "https://cdn.example.com", serverId: "srv_1",
      teamId: "owner", server: { host: "server", port: 22, operatingSystem: "LINUX", directGatewayKeyVersion: 2, teamId: "owner" }, ...override,
    }));
    const response = await GET(new Request("https://app.example.com/api/storage/direct-access?nodeId=node_1&path=file"));
    expect(response.headers.get("location")).toBe("/api/storage/sftp-download?nodeId=node_1&path=file");
  });

  it("never signs a customer's link with the shared secret, and still signs it with a gateway's own key", async () => {
    // A customer picks the signed path through its node's publicBaseUrl and the relative path; with the shared
    // secret that signature would open any older gateway's files.
    const { deriveDirectGatewayServerKey } = await import("@/lib/server/direct-gateway-key");
    const request = async (server: { directGatewayKeyVersion: number } | null) => {
      vi.clearAllMocks();
      requireApiPermissionMock.mockResolvedValueOnce({
        session: { userId: "u_2", username: "tenant", roles: ["operator"], currentTeamId: "team_b" },
      });
      assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
      const node = directNode({ directAccessMode: "DIRECT", publicBaseUrl: "https://attacker.example/media", serverId: server ? "srv_9" : null, server });
      prismaMock.storageNode.findFirst.mockResolvedValueOnce(node);
      return GET(new Request("https://app.example.com/api/storage/direct-access?nodeId=node_9&path=backups%2Fdb.sql.gz"));
    };

    for (const legacy of [null, { directGatewayKeyVersion: 1 }]) {
      const response = await request(legacy);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/api/storage/sftp-download?nodeId=node_9&path=backups%2Fdb.sql.gz");
    }

    const own = await request({ directGatewayKeyVersion: 2 });
    const url = new URL(own.headers.get("location") ?? "");
    const expires = url.searchParams.get("expires") ?? "";
    expect(url.searchParams.get("signature")).toBe(
      crypto.createHmac("sha256", deriveDirectGatewayServerKey("test-secret", "srv_9")).update(`linux-file-v1\0/data/file/backups/db.sql.gz\0${expires}`).digest("hex"),
    );
  });

  it.each([
    ["DIRECT", "LINUX"], ["AUTO", "LINUX"], ["DIRECT", "WINDOWS"], ["AUTO", "WINDOWS"],
  ])("uses managed download in %s mode when the %s gateway cannot confirm the signed target", async (directAccessMode, operatingSystem) => {
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    const publicBaseUrl = "https://cdn.example.com";
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(directNode({
      directAccessMode, publicBaseUrl,
      ...(operatingSystem === "WINDOWS" && {
        basePath: "/C:/Data", serverId: "srv_1",
        server: { operatingSystem, hostKeySha256: "SHA256:server", directGatewayKeyVersion: 3, publicUrl: publicBaseUrl },
      }),
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));

    const result = await GET(new Request("https://app.example.com/api/storage/direct-access?nodeId=node_1&path=sample.txt"));
    expect(result.headers.get("location")).toBe("/api/storage/sftp-download?nodeId=node_1&path=sample.txt");
  });

  it.each([
    { host: "other.example.com" }, { port: 2222 }, { username: "new-user" }, { teamId: "another-customer" },
  ])("does not sign through a server bound to a different SFTP endpoint or customer (%j)", async (change) => {
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(directNode({
      directAccessMode: "DIRECT", publicBaseUrl: "https://cdn.example.com",
      serverId: "srv_1", teamId: "customer",
      server: { operatingSystem: "LINUX", directGatewayKeyVersion: 2, teamId: "customer", host: "sftp.example.com", port: 22, username: "storage" },
      ...change,
    }));
    const result = await GET(new Request("https://app.example.com/api/storage/direct-access?nodeId=node_1&path=sample.txt"));
    expect(result.headers.get("location")).toBe("/api/storage/sftp-download?nodeId=node_1&path=sample.txt");
  });

  it.each([1, 2])("refuses Windows-format links with a key previously used on Linux (version %d)", async (keyVersion) => {
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(directNode({
      directAccessMode: "DIRECT", publicBaseUrl: "https://cdn.example.com",
      basePath: "/C:/Data", serverId: "srv_1", server: { operatingSystem: "WINDOWS", directGatewayKeyVersion: keyVersion, hostKeySha256: "SHA256:server", publicUrl: "https://cdn.example.com" },
    }));
    const result = await GET(new Request("https://app.example.com/api/storage/direct-access?nodeId=node_1&path=sample.txt"));
    expect(result.headers.get("location")).toBe("/api/storage/sftp-download?nodeId=node_1&path=sample.txt");
  });

  it.each([3, 4])("requires a root-bound Windows file protocol at key generation %d", async keyVersion => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { headers: { "x-vch-file-access": "vch-windows-root-v1" } })));
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(directNode({
      directAccessMode: "DIRECT", publicBaseUrl: "https://cdn.example.com",
      basePath: "/C:/Data", serverId: "srv_1", server: { operatingSystem: "WINDOWS", directGatewayKeyVersion: keyVersion, hostKeySha256: "SHA256:server", publicUrl: "https://cdn.example.com" },
    }));
    const result = await GET(new Request("https://app.example.com/api/storage/direct-access?nodeId=node_1&path=sample.txt"));
    expect(prismaMock.fileEntry.findFirst).toHaveBeenCalledWith({
      where: { storageNodeId: "node_1", isDeleted: true, relativePath: { in: ["sample.txt"], mode: "insensitive" } },
      select: { id: true },
    });
    const url = new URL(result.headers.get("location") ?? "");
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: "HEAD" }));
    const { deriveDirectGatewayServerKey } = await import("@/lib/server/direct-gateway-key");
    expect(url.searchParams.get("signature")).toBe(crypto.createHmac("sha256", deriveDirectGatewayServerKey("test-secret", "srv_1", keyVersion, "WINDOWS"))
      .update(`vch-windows-root-v1\0/C:/Data/sample.txt\0/sample.txt\0${url.searchParams.get("expires")}`).digest("hex"));
  });

  it("falls back to managed SFTP when AUTO direct gateway health is unavailable", async () => {
    vi.clearAllMocks();
    const cancel = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 503 })));
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(
      directNode({
        directAccessMode: "AUTO",
        publicBaseUrl: "https://cdn.example.com/media",
        directAccessExpiresSeconds: 600,
      }),
    );
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(
      directNode({
        directAccessMode: "AUTO",
        publicBaseUrl: "https://cdn.example.com/media",
        directAccessExpiresSeconds: 600,
      }),
    );

    const response = await GET(
      new Request(
        "https://app.example.com/api/storage/direct-access?nodeId=node_1&path=movies%2Fdemo.mp4",
      ),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo.mp4",
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("redirects GET requests to the managed SFTP fallback when direct access is unavailable", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(
      directNode({ directAccessMode: "PROXY" }),
    );
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(
      directNode({ directAccessMode: "PROXY" }),
    );

    const response = await GET(
      new Request(
        "https://app.example.com/api/storage/direct-access?nodeId=node_1&path=movies%2Fdemo.mp4",
      ),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo.mp4",
    );
  });

  it("redirects forced-download GET requests through direct access when VPS direct mode is enabled", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });
    assertStorageAccessMock.mockResolvedValueOnce({ allowed: true });
    prismaMock.storageNode.findUnique.mockResolvedValueOnce(
      directNode({
        directAccessMode: "DIRECT",
        publicBaseUrl: "https://cdn.example.com/media",
        directAccessExpiresSeconds: 600,
      }),
    );
    prismaMock.storageNode.findFirst.mockResolvedValueOnce(
      directNode({
        directAccessMode: "DIRECT",
        publicBaseUrl: "https://cdn.example.com/media",
        directAccessExpiresSeconds: 600,
      }),
    );

    const response = await GET(
      new Request(
        "https://app.example.com/api/storage/direct-access?nodeId=node_1&path=movies%2Fdemo.mp4&download=1",
      ),
    );

    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location).toMatch(
      /^https:\/\/cdn\.example\.com\/media\/movies\/demo\.mp4\?expires=\d+&signature=[a-f0-9]{64}&download=1$/,
    );
  });

  it("keeps DELETE as an authenticated no-op for old clients", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({
      session: { userId: "u_1", username: "admin", roles: ["admin"], currentTeamId: null },
    });

    const response = await DELETE(
      new Request("http://local/api/storage/direct-access", {
        method: "DELETE",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      stopped: true,
      mode: "managed-download",
    });
  });
});
