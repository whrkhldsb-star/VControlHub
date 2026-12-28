import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyToken: vi.fn(), loadOwner: vi.fn(), requirePermission: vi.fn(), findPlaybook: vi.fn(), listPlaybooks: vi.fn(),
  createPlaybook: vi.fn(), servers: vi.fn(), runCreate: vi.fn(), runUpdate: vi.fn(), jobCreate: vi.fn(),
}));
vi.mock("@/lib/auth/api-token-verification", async (original) => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verifyToken,
}));
vi.mock("@/lib/auth/owner-session", async (original) => ({
  ...await original<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: mocks.loadOwner,
}));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requirePermission }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: async () => async () => {} }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {
  playbook: { findFirst: mocks.findPlaybook, findMany: mocks.listPlaybooks, create: mocks.createPlaybook },
  server: { findMany: mocks.servers },
  $transaction: async (apply: (tx: unknown) => unknown) => apply({
    server: { findMany: mocks.servers },
    $queryRaw: async () => [{ id: "team1" }],
    playbook: { create: mocks.createPlaybook },
    playbookRun: { create: mocks.runCreate, update: mocks.runUpdate },
    job: { create: mocks.jobCreate },
    jobEvent: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "evt1", ...data, createdAt: new Date() })) },
  }),
} }));

import { GET as list, POST as create } from "../route";
import { GET as get } from "../[id]/route";
import { POST as run } from "../[id]/run/route";
import { POST as dryRun } from "../[id]/dry-run/route";

const ctx = { params: Promise.resolve({ id: "p1" }) };
const command = { id: "cmd", name: "Check uptime", type: "run_command", config: { serverIds: ["srv1"], command: "uptime" } };
const hook = { id: "hook", name: "Alert", type: "call_webhook", config: {
  url: "https://example.org/token-path?key=token-query", method: "POST", headers: { authorization: "token-header" }, body: "token-body",
} };
const playbook = { id: "p1", name: "Cleanup", teamId: "team1", triggerType: "cron",
  triggerConfig: { expression: "* * * * *" }, steps: [command], enabled: true, chainRetry: 0 };
function request(method: string, body?: object, auth: "bearer" | "session" = "bearer") {
  return new Request("http://local/api/playbooks", {
    method,
    headers: {
      ...(auth === "bearer" ? { authorization: "Bearer test-token" } : {}),
      "content-type": "application/json",
    },
    body: body && JSON.stringify(body),
  });
}
function token(...scopes: string[]) { mocks.verifyToken.mockResolvedValue({ userId: "u1", scopes }); }
function session(...permissions: string[]) {
  mocks.requirePermission.mockResolvedValue({
    session: { userId: "u1", roles: ["operator"], currentTeamId: "team1", permissions },
  });
}

describe("effective permissions for playbook definitions and runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadOwner.mockResolvedValue({
      userId: "u1", roles: ["operator"], currentTeamId: "team1",
      permissions: ["playbook:read", "playbook:manage", "playbook:run", "command:execute"],
    });
    mocks.createPlaybook.mockResolvedValue(playbook);
    mocks.findPlaybook.mockResolvedValue(playbook);
    mocks.servers.mockResolvedValue([{ id: "srv1" }]);
    mocks.runCreate.mockResolvedValue({ id: "run" });
    mocks.runUpdate.mockResolvedValue({ id: "run", stepResults: [] });
    mocks.jobCreate.mockResolvedValue({ id: "job" });
  });

  it("lets a scoped token save a disabled definition without running or enabling automation", async () => {
    token("playbook:manage", "playbook:run", "command:execute");
    expect((await create(request("POST", playbook, "bearer"))).status).toBe(403);
    expect(mocks.createPlaybook).not.toHaveBeenCalled();
    expect((await create(request("POST", { ...playbook, enabled: false }, "bearer"))).status).toBe(200);
    expect(mocks.createPlaybook).toHaveBeenCalledOnce();
    mocks.verifyToken.mockClear();
    for (const [path, handler] of [["run", run], ["dry-run", dryRun]] as const) {
      const submit = new Request("http://local/api/playbooks/p1/" + path, {
        method: "POST", headers: { authorization: "Bearer test-token" },
      });
      expect((await handler(submit, ctx)).status).toBe(403);
    }
    expect(mocks.verifyToken).not.toHaveBeenCalled();
    expect(mocks.jobCreate).not.toHaveBeenCalled();
  });

  it("requires the run grant to create enabled automation and the execute grant for command steps", async () => {
    for (const extra of ["playbook:run", "command:execute"]) {
      session("playbook:manage", extra);
      expect((await create(request("POST", playbook, "session"))).status).toBe(403);
    }
    expect(mocks.createPlaybook).not.toHaveBeenCalled();
    session("playbook:manage", "command:execute");
    expect((await create(request("POST", { ...playbook, enabled: false }, "session"))).status).toBe(200);
    session("playbook:manage", "playbook:run", "command:execute");
    expect((await create(request("POST", playbook, "session"))).status).toBe(200);
  });

  it("requires execute and connect on all targets before enqueueing a real command run", async () => {
    session("playbook:run");
    expect((await run(request("POST", undefined, "session"), ctx)).status).toBe(403);
    session("playbook:run", "command:execute");
    mocks.servers.mockResolvedValueOnce([]);
    expect((await run(request("POST", undefined, "session"), ctx)).status).toBe(400);
    expect(mocks.servers).toHaveBeenCalledWith({
      where: { id: { in: ["srv1"] }, AND: [{ teamId: "team1" }, { team: { deletedAt: null }, OR: [
        { userAccess: { none: { userId: "u1" } } }, { userAccess: { some: { userId: "u1", canConnect: true } } },
      ] }] }, select: { id: true },
    });
    expect(mocks.jobCreate).not.toHaveBeenCalled();
    expect((await run(request("POST", undefined, "session"), ctx)).status).toBe(202);
    session("playbook:run");
    expect((await dryRun(request("POST", undefined, "session"), ctx)).status).toBe(202);
  });

  it("projects webhook configs on list and detail according to the token's own manage grant", async () => {
    const definition = { ...playbook, steps: [{ ...hook, name: hook.config.url, oldUrl: hook.config.url }] };
    mocks.findPlaybook.mockResolvedValue(definition);
    mocks.listPlaybooks.mockResolvedValue([definition]);
    for (const manage of [false, true]) {
      token("playbook:read", ...(manage ? ["playbook:manage"] : []));
      const listBody = await (await list(request("GET"))).json();
      const detailBody = await (await get(request("GET"), ctx)).json();
      for (const row of [listBody.playbooks[0], detailBody.playbook]) {
        expect(row.steps[0].config).toEqual(manage ? hook.config : {
          method: "POST", host: "example.org", hasHeaders: true, hasBody: true, urlConfigured: true,
        });
        if (!manage) expect(JSON.stringify(row)).not.toMatch(/token-(path|query|header|body)/);
      }
    }
  });
});
