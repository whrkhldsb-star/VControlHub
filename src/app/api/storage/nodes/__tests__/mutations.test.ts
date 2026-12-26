// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "../route";
import { DELETE, PATCH } from "../[id]/route";
import { POST as health } from "../[id]/health/route";
import { POST as pair } from "../[id]/pair/route";

const mocks = vi.hoisted(() => ({
  create: vi.fn(), update: vi.fn(), remove: vi.fn(), audit: vi.fn(),
  check: vi.fn(), pair: vi.fn(), revalidate: vi.fn(),
}));
const session = { userId: "u", currentTeamId: "customer", roles: ["admin"] };
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session }) }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.audit }));
vi.mock("@/lib/storage/service-nodes", () => ({
  createStorageNode: mocks.create, updateStorageNode: mocks.update, deleteStorageNode: mocks.remove, checkStorageNodeHealth: mocks.check,
}));
vi.mock("@/lib/storage/agent-file-queue", () => ({ pairFileShare: mocks.pair }));

const context = { params: Promise.resolve({ id: "dav" }) };
function request(method: string, body?: object) {
  return new Request("http://localhost/api/storage/nodes", {
    method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", cookie: "vps-locale=en" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.create.mockResolvedValue({ id: "dav", name: "DAV", driver: "WEBDAV" });
});

it("passes WebDAV credentials only to the node service and preserves a blank password on edit", async () => {
  const webdavConfig = { url: "https://dav.example.com", authType: "basic", username: "alice", password: "secret" };
  const input = { name: "DAV", driver: "WEBDAV", basePath: "/", webdavConfig };
  const created = await POST(request("POST", input));
  expect(created.status).toBe(201);
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ ...input, isDefault: false }), session);
  expect(mocks.audit).toHaveBeenCalledWith("u", "storage.node.create", { storageNodeId: "dav", name: "DAV", driver: "WEBDAV" }, undefined, "customer");
  const updated = await PATCH(request("PATCH", { ...input, webdavConfig: { ...webdavConfig, password: "" } }), context);
  expect(updated.status).toBe(200);
  expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ storageNodeId: "dav", webdavConfig: { ...webdavConfig, password: "" } }), session);
  expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret");
  expect(await created.text()).not.toContain("secret");
});

it("reports when a changed root forced the requested gateway back to proxy mode", async () => {
  mocks.update.mockResolvedValueOnce({ directAccessMode: "PROXY" });
  const response = await PATCH(request("PATCH", { directAccessMode: "AUTO", basePath: "/new" }), context);
  expect(response.status).toBe(200);
  expect((await response.json()).success).toContain("PROXY");
});

it("distinguishes an omitted connection field from one cleared by the operator", async () => {
  await PATCH(request("PATCH", { name: "Edited", host: null, isDefault: false }), context);
  expect(mocks.update).toHaveBeenCalledWith({ storageNodeId: "dav", name: "Edited", host: null, isDefault: false }, session);
  expect(mocks.audit).toHaveBeenCalledWith("u", "storage.node.update", { storageNodeId: "dav" }, undefined, "customer");
});

it("rejects missing connections and body attempts to override the node id", async () => {
  expect((await POST(request("POST", { driver: "SFTP", name: "SFTP", basePath: "/" }))).status).toBe(400);
  expect((await PATCH(request("PATCH", { storageNodeId: "another" }), context)).status).toBe(400);
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.audit).not.toHaveBeenCalled();
});

it("unmounts within the session and refreshes all storage views", async () => {
  expect((await DELETE(request("DELETE"), context)).status).toBe(200);
  expect(mocks.remove).toHaveBeenCalledWith("dav", session);
  expect(mocks.audit).toHaveBeenCalledWith("u", "storage.node.delete", { storageNodeId: "dav" }, undefined, "customer");
  expect(mocks.revalidate.mock.calls.flat()).toEqual(["/", "/servers", "/storage", "/files"]);
});

it("reports the health transport and invalidates the file and storage views", async () => {
  const result = { healthStatus: "HEALTHY", transport: "WebDAV" };
  mocks.check.mockResolvedValue(result);
  const response = await health(request("POST"), context);
  expect(mocks.check).toHaveBeenCalledWith("dav", session);
  expect(await response.json()).toMatchObject({ health: result, success: expect.stringContaining("WebDAV") });
  expect(mocks.revalidate.mock.calls.flat()).toEqual(["/storage", "/files"]);
});

it("returns the one-time pairing token with caching disabled and audits only the node", async () => {
  mocks.pair.mockResolvedValue("secret-pairing-token");
  const response = await pair(request("POST"), context);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(mocks.pair).toHaveBeenCalledWith("dav", session, undefined);
  expect(await response.json()).toEqual({ token: "secret-pairing-token" });
  expect(mocks.audit).toHaveBeenCalledWith("u", "storage.agent.pair", { storageNodeId: "dav" }, undefined, "customer");
});
