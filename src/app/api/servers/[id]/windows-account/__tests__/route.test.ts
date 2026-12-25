import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireApiPermission: vi.fn(), read: vi.fn(), unlock: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/rdp/windows-account", () => ({ readWindowsAccount: mocks.read, unlockWindowsAccount: mocks.unlock }));

const route = await import("../route");
const session = { userId: "u", username: "ops", roles: ["operator"], permissions: [] as string[], currentTeamId: "t" };
const signIn = (...permissions: string[]) => mocks.requireApiPermission.mockImplementation(async (permission: string) =>
  permissions.includes(permission) ? { session: { ...session, permissions } } : NextResponse.json({ error: "Forbidden" }, { status: 403 }));
let requests = 0;
const call = (method: "GET" | "POST") => route[method](new Request("http://hub.test/api/servers/w/windows-account", {
  method, headers: { "content-type": "application/json", origin: "http://hub.test", "x-forwarded-for": `192.0.2.${++requests}` }, ...(method === "POST" ? { body: "{}" } : {}),
}), { params: Promise.resolve({ id: "w" }) });

describe("the Windows account of a server's remote desktop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.read.mockResolvedValue({ account: "ops", state: "locked", unlocksInSeconds: 60, failures: [], canUnlock: true });
    mocks.unlock.mockResolvedValue({ commandId: "c1", waitsForApproval: false });
  });

  it("is told to whoever may open the desktop", async () => {
    signIn("server:ssh");
    const response = await call("GET");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ account: "ops", state: "locked" });
    expect(mocks.read).toHaveBeenCalledWith(expect.objectContaining({ userId: "u" }), "w");
    signIn("server:read");
    expect((await call("GET")).status).toBe(403);
  });

  it("is unlocked by whoever may file commands", async () => {
    signIn("server:ssh");
    expect((await call("POST")).status).toBe(403);
    expect(mocks.unlock).not.toHaveBeenCalled();
    signIn("server:ssh", "command:create");
    const response = await call("POST");
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ commandId: "c1", waitsForApproval: false });
  });
});
