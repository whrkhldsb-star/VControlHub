import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireApiPermissionMock, assertStorageAccessMock, prismaMock } = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  assertStorageAccessMock: vi.fn(),
  prismaMock: {
    // findUnique only answers the recycle bin's case-sensitivity lookup; the node itself is loaded with findFirst.
    storageNode: { findFirst: vi.fn(), findUnique: vi.fn() },
    fileEntry: { findFirst: vi.fn() },
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: requireApiPermissionMock }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn().mockResolvedValue([{ address: "203.0.113.10", family: 4 }]),
  default: { lookup: vi.fn().mockResolvedValue([{ address: "203.0.113.10", family: 4 }]) },
}));
// The gateway probe goes through the pinned dispatcher in production; here it is the stubbed global fetch.
vi.mock("@/lib/security/pinned-fetch", () => ({
  fetchWithPinnedDns: (url: string | URL, init?: RequestInit) => globalThis.fetch(url, init),
}));
// The relay resolves SSH credentials before its own checks. A request it allows stops at the connection.
vi.mock("@/lib/ssh/sftp-credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh/sftp-credentials")>()),
  resolveStorageSshCredentials: vi.fn(() => ({
    host: "203.0.113.20", port: 22, username: "storage", connectionType: "PASSWORD", password: "secret", hostKeySha256: "a".repeat(64),
  })),
}));
vi.mock("@/lib/ssh/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh/client")>()),
  connectSsh: vi.fn(async () => { throw new Error("no SSH host in this test"); }),
}));

import { GET as issue } from "../route";
import { GET as relay } from "../../sftp-download/route";

const HUB = "https://hub.example.com";
const FILE = "nodeId=node_1&path=movies%2Fdemo.mp4";
const RELAYED = "/api/storage/sftp-download?nodeId=node_1&path=movies%2Fdemo.mp4&download=1";
const tenant = { userId: "u_2", username: "operator", roles: ["operator"], currentTeamId: "team_b" };

function node(overrides: Record<string, unknown> = {}) {
  return {
    id: "node_1",
    name: "media",
    basePath: "/data/file",
    driver: "SFTP",
    directAccessMode: "DIRECT",
    publicBaseUrl: "https://cdn.example.com/media",
    directAccessExpiresSeconds: 600,
    serverId: "srv_1",
    teamId: "team_b",
    host: null,
    port: null,
    username: null,
    hostKeySha256: null,
    server: { enabled: true, directGatewayKeyVersion: 2, operatingSystem: "LINUX", teamId: "team_b", host: "203.0.113.20", port: 22, username: "storage", hostKeySha256: null, publicUrl: null },
    ...overrides,
  };
}

const healthyGateway = () => new Response(null, { status: 200, headers: { "X-VCH-File-Access": "linux-file-v1" } });
const download = (query = FILE, hub = HUB) => issue(new Request(`${hub}/api/storage/direct-access?${query}&download=1`));

describe("downloading through /api/storage/direct-access", () => {
  let probe: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STORAGE_DIRECT_ACCESS_SECRET = "test-secret";
    probe = vi.fn(async () => healthyGateway());
    vi.stubGlobal("fetch", probe);
    requireApiPermissionMock.mockResolvedValue({ session: tenant });
    assertStorageAccessMock.mockResolvedValue({ allowed: true });
    prismaMock.storageNode.findFirst.mockResolvedValue(node());
    prismaMock.fileEntry.findFirst.mockResolvedValue(null);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hands an allowed download to the node's own gateway as a short-lived attachment link", async () => {
    const before = Math.floor(Date.now() / 1000);
    // Nothing in the request names where to go: only the node's stored gateway address does.
    const response = await download(`${FILE}&url=https%3A%2F%2Fevil.example%2Fx&publicBaseUrl=https%3A%2F%2Fevil.example&redirect=%2F%2Fevil.example`);

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin).toBe("https://cdn.example.com");
    expect(location.pathname).toBe("/media/movies/demo.mp4");
    expect(location.searchParams.get("download")).toBe("1");
    expect(location.searchParams.get("signature")).toMatch(/^[a-f0-9]{64}$/);
    const expires = Number(location.searchParams.get("expires"));
    expect(expires).toBeGreaterThanOrEqual(before + 600);
    expect(expires).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 600);
    // The gateway confirmed this very file before the browser was sent to it.
    expect(probe).toHaveBeenCalledTimes(1);
    expect(String(probe.mock.calls[0]![0])).toBe(location.toString().replace("&download=1", ""));
    expect(assertStorageAccessMock).toHaveBeenCalledWith(expect.objectContaining({ session: tenant, storageNodeId: "node_1", relativePath: "movies/demo.mp4", operation: "read" }));
  });

  it.each<readonly [string, string, number, () => void]>([
    ["an account without storage:read", FILE, 403, () => { requireApiPermissionMock.mockImplementation(async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 })); }],
    ["a node of another customer", FILE, 404, () => { prismaMock.storageNode.findFirst.mockResolvedValue(null); }],
    ["a path outside the account's grants", FILE, 403, () => { assertStorageAccessMock.mockResolvedValue({ allowed: false, reason: "no_access" }); }],
    ["a file in the recycle bin", FILE, 404, () => { prismaMock.fileEntry.findFirst.mockResolvedValue({ id: "deleted" }); }],
    ["a path above the node root", "nodeId=node_1&path=..%2F..%2Fetc%2Fpasswd", 400, () => {}],
  ])("refuses %s as the relay does, before any link is signed or probed", async (_case, query, status, arrange) => {
    arrange();

    const relayed = await relay(new Request(`${HUB}/api/storage/sftp-download?${query}&download=1`));
    const issued = await download(query);

    expect(relayed.status).toBe(status);
    expect(issued.status).toBe(status);
    expect(issued.headers.get("location")).toBeNull();
    expect(await issued.text()).not.toContain("signature=");
    expect(probe).not.toHaveBeenCalled();
  });

  it("looks the node up inside the session's customer, as the relay does", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await relay(new Request(`${HUB}/api/storage/sftp-download?${FILE}&download=1`));
    await download();

    const scopes = prismaMock.storageNode.findFirst.mock.calls.map(([query]) => query.where);
    expect(scopes).toHaveLength(2);
    for (const where of scopes) expect(where).toEqual({ id: "node_1", teamId: "team_b", team: { deletedAt: null } });
  });

  it.each<readonly [string, () => void]>([
    ["the node's policy is relay only", () => { prismaMock.storageNode.findFirst.mockResolvedValue(node({ directAccessMode: "PROXY" })); }],
    ["automatic mode has no gateway address", () => { prismaMock.storageNode.findFirst.mockResolvedValue(node({ directAccessMode: "AUTO", publicBaseUrl: null })); }],
    ["the gateway is unhealthy", () => { probe.mockResolvedValue(new Response(null, { status: 503 })); }],
    ["the gateway cannot be reached", () => { probe.mockRejectedValue(new Error("connect ETIMEDOUT")); }],
    ["the answer does not come from a gateway", () => { probe.mockResolvedValue(new Response(null, { status: 200 })); }],
    ["the gateway cannot serve this file", () => { probe.mockResolvedValue(new Response(null, { status: 404, headers: { "X-VCH-File-Access": "linux-file-v1" } })); }],
    ["the stored gateway address is not usable", () => { prismaMock.storageNode.findFirst.mockResolvedValue(node({ publicBaseUrl: "http://127.0.0.1:31888/files" })); }],
    ["the node's server is disabled", () => { prismaMock.storageNode.findFirst.mockResolvedValue(node({ server: { ...node().server, enabled: false } })); }],
    ["the node is bound to another customer's server", () => { prismaMock.storageNode.findFirst.mockResolvedValue(node({ server: { ...node().server, teamId: "team_a" } })); }],
    ["the gateway still holds the shared key", () => { prismaMock.storageNode.findFirst.mockResolvedValue(node({ server: { ...node().server, directGatewayKeyVersion: 1 } })); }],
  ])("relays the same download when %s", async (_case, arrange) => {
    arrange();

    const response = await download();

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(RELAYED);
  });

  it("relays a download on a driver without direct access through that driver's route", async () => {
    prismaMock.storageNode.findFirst.mockResolvedValue(node({ driver: "WEBDAV", basePath: "", server: null, serverId: null }));

    const response = await download();

    expect(response.headers.get("location")).toBe("/api/storage/webdav-download?nodeId=node_1&path=movies%2Fdemo.mp4&download=1");
    expect(probe).not.toHaveBeenCalled();
  });

  it("relays a download a browser would block: a plain-HTTP gateway behind an HTTPS hub", async () => {
    prismaMock.storageNode.findFirst.mockResolvedValue(node({ publicBaseUrl: "http://cdn.example.com/media" }));

    expect((await download()).headers.get("location")).toBe(RELAYED);
    // The same gateway is fine for a hub that is itself served over HTTP.
    const plain = await download(FILE, "http://hub.example.com");
    expect(plain.headers.get("location")).toMatch(/^http:\/\/cdn\.example\.com\/media\/movies\/demo\.mp4\?expires=\d+&signature=[a-f0-9]{64}&download=1$/);
  });

  it("keeps answering with the error when the link is opened, not downloaded", async () => {
    prismaMock.storageNode.findFirst.mockResolvedValue(node({ publicBaseUrl: "http://127.0.0.1:31888/files" }));

    const response = await issue(new Request(`${HUB}/api/storage/direct-access?${FILE}`));

    expect(response.status).toBe(500);
    expect(response.headers.get("location")).toBeNull();
  });

  it("writes neither the signature nor the signed link to the log", async () => {
    const lines: string[] = [];
    for (const method of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }

    const issued = await download();
    const signature = new URL(issued.headers.get("location") ?? "").searchParams.get("signature") ?? "";
    prismaMock.storageNode.findFirst.mockResolvedValue(node({ publicBaseUrl: "http://127.0.0.1:31888/files" }));
    await download();

    expect(signature).toMatch(/^[a-f0-9]{64}$/);
    // Both requests were logged, the second one with the reason it was relayed.
    expect(lines.some((line) => line.includes("/api/storage/direct-access"))).toBe(true);
    expect(lines.some((line) => line.includes("relaying through the hub"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain(signature);
      expect(line).not.toContain("signature=");
      expect(line).not.toContain("cdn.example.com");
    }
  });
});
