import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NotFoundError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  requireApiPermission: vi.fn(),
  listServiceWatches: vi.fn(),
  markServiceWatch: vi.fn(),
  unmarkServiceWatch: vi.fn(),
  ensureServiceDownRule: vi.fn(),
  serviceDownRuleFor: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/server-services", () => ({
  listServiceWatches: mocks.listServiceWatches, markServiceWatch: mocks.markServiceWatch, unmarkServiceWatch: mocks.unmarkServiceWatch,
}));
vi.mock("@/lib/alert/service-down-rule", () => ({ ensureServiceDownRule: mocks.ensureServiceDownRule, serviceDownRuleFor: mocks.serviceDownRuleFor }));

const route = await import("../route");

const viewer = { userId: "u-view", username: "vera", roles: ["viewer"], permissions: ["server:read"], currentTeamId: "team-a" };
const operator = { ...viewer, userId: "u-op", roles: ["operator"], permissions: ["server:read", "command:create"] };

function signIn(session: typeof viewer) {
  mocks.requireApiPermission.mockImplementation(async (permission: string) =>
    session.permissions.includes(permission) ? { session } : NextResponse.json({ error: "Forbidden" }, { status: 403 }));
}

let requests = 0;
const params = { params: Promise.resolve({ id: "srv-1" }) };
const url = "http://hub.test/api/servers/srv-1/services/watches";
const write = (method: string, body?: unknown, query = "") => new Request(url + query, {
  method, headers: { "content-type": "application/json", origin: "http://hub.test", "x-forwarded-for": `192.0.2.${++requests}` },
  ...(body ? { body: JSON.stringify(body) } : {}),
});

const watch = { name: "maibot.service", state: null, exitCode: null, down: false, resting: false, seenAt: null, downSince: null };
const rule = { id: "rule-1", name: "Service watch", state: "on" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listServiceWatches.mockResolvedValue({ list: { watches: [watch], checkedAt: null, checkError: null, canMark: false }, server: { id: "srv-1", teamId: "team-a" } });
  mocks.markServiceWatch.mockResolvedValue({ watch, server: { id: "srv-1", teamId: "team-a" } });
  mocks.ensureServiceDownRule.mockResolvedValue({ rule, created: "on" });
  mocks.serviceDownRuleFor.mockResolvedValue(rule);
});

describe("the marks of a server's services", () => {
  it("shows a reader the marks and the rule that tells about them", async () => {
    signIn(viewer);
    const response = await route.GET(new Request(url), params);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ watches: [watch], checkedAt: null, checkError: null, canMark: false, rule });
    expect(mocks.listServiceWatches).toHaveBeenCalledWith(viewer, "srv-1");
  });

  it("lets nobody mark or unmark who may not file commands", async () => {
    signIn(viewer);
    expect((await route.POST(write("POST", { name: "maibot.service" }), params)).status).toBe(403);
    expect((await route.DELETE(write("DELETE", undefined, "?name=maibot.service"), params)).status).toBe(403);
    expect(mocks.markServiceWatch).not.toHaveBeenCalled();
    expect(mocks.unmarkServiceWatch).not.toHaveBeenCalled();
  });

  it("marks for an operator and says whether the rule was created just now", async () => {
    signIn(operator);
    const response = await route.POST(write("POST", { name: "maibot.service" }), params);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ watch, rule, ruleCreated: "on" });
    expect(mocks.ensureServiceDownRule).toHaveBeenCalledWith(operator, { id: "srv-1", teamId: "team-a" });
  });

  it("answers a foreign server like an unknown one and creates no rule for it", async () => {
    signIn(operator);
    mocks.markServiceWatch.mockRejectedValue(new NotFoundError("Server not found"));
    mocks.listServiceWatches.mockRejectedValue(new NotFoundError("Server not found"));
    expect((await route.POST(write("POST", { name: "maibot.service" }), params)).status).toBe(404);
    expect((await route.GET(new Request(url), params)).status).toBe(404);
    expect(mocks.ensureServiceDownRule).not.toHaveBeenCalled();
  });

  it("unmarks by name", async () => {
    signIn(operator);
    expect((await route.DELETE(write("DELETE", undefined, "?name=maibot.service"), params)).status).toBe(200);
    expect(mocks.unmarkServiceWatch).toHaveBeenCalledWith(operator, "srv-1", "maibot.service");
  });
});
