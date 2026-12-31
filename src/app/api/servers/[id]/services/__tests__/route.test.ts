import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiPermission: vi.fn(),
  findFirst: vi.fn(),
  runDirectServerCommand: vi.fn(),
  submitPersonCommand: vi.fn(),
  previewCommandSubmission: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findFirst: mocks.findFirst }, serverServiceWatch: { findMany: vi.fn(async () => []), updateMany: vi.fn(async () => ({ count: 0 })) } } }));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: mocks.runDirectServerCommand }));
vi.mock("@/lib/command/person-submission", () => ({ submitPersonCommand: mocks.submitPersonCommand }));
vi.mock("@/lib/command/preview", () => ({ previewCommandSubmission: mocks.previewCommandSubmission }));

const route = await import("../route");
const logRoute = await import("../log/route");

const viewer = { userId: "u-view", username: "vera", roles: ["viewer"], permissions: ["server:read", "command:read"], currentTeamId: "team-a" };
const operator = { ...viewer, userId: "u-op", roles: ["operator"], permissions: ["server:read", "command:read", "command:create", "command:execute"] };

/** The guard answers for the permission each method asks, as the session holds it. */
function signIn(session: typeof viewer) {
  mocks.requireApiPermission.mockImplementation(async (permission: string) =>
    session.permissions.includes(permission) ? { session } : NextResponse.json({ error: "Forbidden" }, { status: 403 }));
}

const linuxServer = {
  id: "srv-1", name: "web-1", teamId: "team-a", enabled: true, operatingSystem: "LINUX", managementMode: "AGENT",
  connectionType: "PASSWORD", password: "x", sshKey: null, osDialect: null, username: "deploy",
};

// Every request from an address of its own: the limit on filing commands counts per caller.
let requests = 0;
const params = { params: Promise.resolve({ id: "srv-1" }) };
const get = () => route.GET(new Request("http://hub.test/api/servers/srv-1/services"), params);
const post = (body: unknown) => route.POST(new Request("http://hub.test/api/servers/srv-1/services", {
  method: "POST", headers: { "content-type": "application/json", origin: "http://hub.test", "x-forwarded-for": `192.0.2.${++requests}` }, body: JSON.stringify(body),
}), params);

const listing = "Id=nginx.service\nDescription=nginx\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Mon 2026-12-21 06:12:44 UTC\n@@vch-unit-files@@\nnginx.service enabled enabled\n";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findFirst.mockResolvedValue(linuxServer);
  mocks.runDirectServerCommand.mockResolvedValue({ ok: true, transport: "agent", result: { stdout: listing, stderr: "", exitCode: 0 } });
  mocks.submitPersonCommand.mockResolvedValue({ id: "cmd-1", status: "RUNNING", requiresApproval: false, riskLevel: "medium" });
  mocks.previewCommandSubmission.mockResolvedValue({ requiresApproval: false, denylisted: false, riskLevel: "medium", riskReasons: [] });
});

describe("the services of a server", () => {
  it("lets a reader see the list, read directly without a command request", async () => {
    signIn(viewer);
    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ system: "systemd", transport: "agent", services: [expect.objectContaining({ name: "nginx.service", state: "running" })] });
    expect(mocks.runDirectServerCommand).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 20_000 }));
    expect(mocks.submitPersonCommand).not.toHaveBeenCalled();
  });

  it("lets a reader file nothing", async () => {
    signIn(viewer);
    expect((await post({ action: "restart", name: "nginx.service" })).status).toBe(403);
    expect(mocks.submitPersonCommand).not.toHaveBeenCalled();
  });

  it("answers a foreign server like an unknown one", async () => {
    signIn(operator);
    mocks.findFirst.mockResolvedValue(null);
    expect((await get()).status).toBe(404);
    expect((await post({ action: "restart", name: "nginx.service" })).status).toBe(404);
    expect(mocks.runDirectServerCommand).not.toHaveBeenCalled();
  });

  it("refuses the platform's own units under the prefix they were installed with, though the page offers nothing on them", async () => {
    signIn(operator);
    const unit = (name: string) => listing.split("\n@@")[0]!.replaceAll("nginx", name);
    const stdout = `${["console-next", "console-worker", "console-ssh-ws"].map(unit).join("\n\n")}\n@@vch-unit-files@@\n`;
    mocks.runDirectServerCommand.mockResolvedValue({ ok: true, transport: "agent", result: { stdout, stderr: "", exitCode: 0 } });
    const response = await post({ action: "stop", name: "console-next.service" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/VControlHub/);
    expect(mocks.submitPersonCommand).not.toHaveBeenCalled();
  });

  it("says a disabled server is disabled instead of reading it", async () => {
    signIn(operator);
    mocks.findFirst.mockResolvedValue({ ...linuxServer, enabled: false });
    const response = await get();
    expect(response.status).toBe(409);
    expect((await response.json()).details).toMatchObject({ reason: "disabled" });
    expect(mocks.runDirectServerCommand).not.toHaveBeenCalled();
  });

  it("says a Windows server without its Agent needs the Agent", async () => {
    signIn(operator);
    mocks.findFirst.mockResolvedValue({ ...linuxServer, operatingSystem: "WINDOWS", managementMode: "SSH" });
    expect((await (await get()).json()).details).toMatchObject({ reason: "agent_required" });
  });

  it("says the server did not answer in time", async () => {
    signIn(operator);
    mocks.runDirectServerCommand.mockResolvedValue({ ok: true, transport: "agent", result: { stdout: "", stderr: "Agent command timed out", exitCode: 124 } });
    const response = await get();
    expect(response.status).toBe(504);
    expect((await response.json()).details).toMatchObject({ reason: "timeout" });
  });

  it("files a restart as the person's command with the text built on the server", async () => {
    signIn(operator);
    const response = await post({ action: "restart", name: "nginx.service" });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      id: "cmd-1", commandId: "cmd-1", status: "RUNNING", requiresApproval: false, waitingForApproval: false, finished: false, riskLevel: "medium",
    });
    expect(mocks.submitPersonCommand).toHaveBeenCalledWith(operator, {
      title: "Restart service: nginx.service", command: "sudo -n systemctl restart -- nginx.service", serverIds: ["srv-1"],
    });
  });

  it("files for approval when the person may file but not run commands, and refuses a hostile name", async () => {
    signIn({ ...operator, permissions: ["server:read", "command:create"] });
    await post({ action: "stop", name: "nginx.service" });
    expect(mocks.submitPersonCommand).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ approvalRequired: true }));
    const refused = await post({ action: "restart", name: "nginx; reboot" });
    expect(refused.status).toBe(400);
    expect(mocks.submitPersonCommand).toHaveBeenCalledTimes(1);
  });

  it("asks once before a severe change that would run at once, and files it when it is confirmed", async () => {
    signIn(operator);
    mocks.previewCommandSubmission.mockResolvedValue({ requiresApproval: false, denylisted: false, riskLevel: "high", riskReasons: ["high.access_cut"] });
    const asked = await post({ action: "stop", name: "ssh.service" });
    expect(asked.status).toBe(409);
    expect((await asked.json()).details).toMatchObject({ requiresConfirmation: true, riskLevel: "high", riskReasons: ["high.access_cut"] });
    expect(mocks.submitPersonCommand).not.toHaveBeenCalled();
    expect((await post({ action: "stop", name: "ssh.service", acknowledgeRisk: true })).status).toBe(201);
    expect(mocks.submitPersonCommand).toHaveBeenCalledOnce();
  });

  it("does not ask here about a severe change that an approver is asked about", async () => {
    signIn(operator);
    mocks.previewCommandSubmission.mockResolvedValue({ requiresApproval: true, denylisted: false, riskLevel: "high", riskReasons: ["high.access_cut"] });
    mocks.submitPersonCommand.mockResolvedValue({ id: "cmd-2", status: "PENDING_APPROVAL", requiresApproval: true, riskLevel: "high" });
    const response = await post({ action: "stop", name: "ssh.service" });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ status: "PENDING_APPROVAL" });
  });

  it("reads a service's log masked, refusing a hostile name before anything runs", async () => {
    signIn(viewer);
    mocks.runDirectServerCommand.mockResolvedValue({ ok: true, transport: "agent", result: { stdout: "2026-12-22T08:00:00+0000 web-1 nginx[1]: password=hunter2secret\n", stderr: "", exitCode: 0 } });
    const ok = await logRoute.GET(new Request("http://hub.test/api/servers/srv-1/services/log?name=nginx.service"), params);
    expect(ok.status).toBe(200);
    expect((await ok.json()).text).not.toContain("hunter2secret");
    const bad = await logRoute.GET(new Request("http://hub.test/api/servers/srv-1/services/log?name=x%3Breboot"), params);
    expect(bad.status).toBe(400);
    expect(mocks.runDirectServerCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps a service's log from an account that may not read what commands print, and still lists the services", async () => {
    signIn({ ...viewer, permissions: ["server:read"] });
    const log = await logRoute.GET(new Request("http://hub.test/api/servers/srv-1/services/log?name=nginx.service"), params);
    expect(log.status).toBe(403);
    expect(mocks.runDirectServerCommand).not.toHaveBeenCalled();
    expect((await get()).status).toBe(200);
  });
});
