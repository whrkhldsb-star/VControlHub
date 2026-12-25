// @vitest-environment jsdom
import { createElement } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const db = {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    user: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), createMany: vi.fn(), update: vi.fn() },
    revokedSession: { findUnique: vi.fn(), createMany: vi.fn() },
    role: { findUnique: vi.fn() },
    team: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    teamMember: { findUnique: vi.fn(), findMany: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    identityTemplate: { findMany: vi.fn() },
    userServerAccess: { deleteMany: vi.fn() },
    userStorageAccess: { deleteMany: vi.fn(), findMany: vi.fn() },
    userRole: { upsert: vi.fn(), deleteMany: vi.fn() },
    shareLink: { updateMany: vi.fn() },
    snippet: { create: vi.fn(), findMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), findMany: vi.fn() },
    server: { findMany: vi.fn() },
    aiHostedAction: { findFirst: vi.fn() },
    aiMessage: { findMany: vi.fn() },
    auditLog: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
    deploymentRun: { findMany: vi.fn() },
    deploymentRollbackRun: { findMany: vi.fn() },
    ticket: { findMany: vi.fn() },
    storageNode: { findFirst: vi.fn(), findMany: vi.fn() },
    fileEntry: { findFirst: vi.fn() },
    setting: { findMany: vi.fn(), findUnique: vi.fn() },
    apiToken: { create: vi.fn(), updateMany: vi.fn() },
  };
  return {
    db,
    revoked: new Map<string, { sid: string; userId: string; expiresAt: Date }>(),
    publish: vi.fn(),
    getApiSession: vi.fn(),
    session: { current: null as unknown },
    previewImport: vi.fn(),
    executeImport: vi.fn(),
    createCommandRequest: vi.fn(),
    fetchTargetOutputTails: vi.fn(),
    apiPost: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ prisma: h.db, isUniqueViolation: () => false }));
vi.mock("@/lib/notification/bus", () => ({ getNotificationBus: () => ({ publish: h.publish }) }));
vi.mock("@/lib/auth/api-session", () => ({ getApiSession: h.getApiSession }));
vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: async (request: Request, _options: unknown, handler: (ctx: { session: unknown; body: unknown }) => Promise<Response>) => {
    try {
      const body = await request.clone().json().catch(() => undefined);
      return await handler({ session: h.session.current, body });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      return new Response(JSON.stringify({ error: (error as Error).message, kind: (error as Error).name }), { status });
    }
  },
}));
vi.mock("@/lib/http/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/http/api-client")>()),
  api: { post: h.apiPost },
}));
import { POST as signOutRoute } from "@/app/api/auth/signout/route";
import { SignOutButton } from "@/components/sign-out-button";
import { createPending2faToken, createSessionToken, getPending2faCookieName, getSessionCookieName, reissueSessionForTeam, revokePending2faToken, verifyPending2faToken, verifySessionToken, type SessionPayload } from "@/lib/auth/session";
import { AuthError } from "@/lib/errors";
import { ApiError } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { deliverSessionSignout, onSessionSignout, SESSION_SIGNOUT_MESSAGE_TYPE, sessionTokenHash } from "@/lib/ws/session-signout";

type Row = Record<string, unknown>;
type UserRow = {
  id: string; username: string; status: string; mustChangePassword: boolean; passwordHash: string; sessionEpoch: number;
  roles: Array<{ role: { key: string } }>;
  teamMembership: { teamId: string; team: { deletedAt: Date | null }; identityTemplate: { permissions: string[] } } | null;
};

const sql = (strings: TemplateStringsArray) => strings.join("?").replace(/\s+/g, " ").trim();

function customerRow(over: Partial<UserRow> = {}): UserRow {
  return {
    id: "u_1", username: "alice", status: "ACTIVE", mustChangePassword: false, passwordHash: "$2b$10$fixture-hash", sessionEpoch: 0,
    roles: [],
    teamMembership: { teamId: "team_a", team: { deletedAt: null }, identityTemplate: { permissions: ["api-token:manage", "health:read"] } },
    ...over,
  };
}

function adminRow(over: Partial<UserRow> = {}): UserRow {
  return customerRow({ id: "u_admin", username: "admin", roles: [{ role: { key: "admin" } }], teamMembership: null, ...over });
}

/** A sign-in of `row` and the session `verifySessionToken` derives from it, as a route sees it. */
async function signIn(row: UserRow, payload: Partial<SessionPayload> = {}) {
  h.db.user.findUnique.mockResolvedValue(row);
  const cookie = await createSessionToken({
    userId: row.id, username: row.username, roles: row.roles.map(({ role }) => role.key) as SessionPayload["roles"],
    mustChangePassword: row.mustChangePassword, currentTeamId: row.teamMembership?.teamId ?? null, ...payload,
  });
  h.db.$queryRaw.mockImplementation(async (parts: TemplateStringsArray, inputs: string) => {
    if (!sql(parts).includes('AS "roleKeys"')) return [];
    return (JSON.parse(inputs) as [string, string | null, string][]).map(([, selected, sid]) => ({ ...row, roleKeys: row.roles.map(({ role }) => role.key),
      memberTeamId: row.teamMembership?.teamId ?? null, selectedTeamId: selected, identityPermissions: row.teamMembership?.identityTemplate.permissions ?? null, revoked: h.revoked.has(sid) }));
  });
  return { cookie, session: await verifySessionToken(cookie) };
}

beforeEach(() => {
  vi.resetAllMocks();
  h.revoked.clear();
  h.session.current = null;
  h.db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: unknown) => unknown)(h.db) : Promise.all(arg as unknown[])));
  h.db.$queryRaw.mockResolvedValue([]);
  h.db.revokedSession.findUnique.mockImplementation(async ({ where }: { where: { sid: string } }) => (h.revoked.has(where.sid) ? { sid: where.sid } : null));
  h.db.revokedSession.createMany.mockImplementation(async ({ data }: { data: Array<{ sid: string; userId: string; expiresAt: Date }> }) => {
    let count = 0;
    for (const row of data) {
      if (h.revoked.has(row.sid)) continue;
      h.revoked.set(row.sid, row);
      count += 1;
    }
    return { count };
  });
  h.db.shareLink.updateMany.mockResolvedValue({ count: 0 });
  h.db.auditLog.create.mockResolvedValue({});
  for (const delegate of [h.db.server, h.db.aiMessage, h.db.auditLog, h.db.deploymentRun, h.db.deploymentRollbackRun, h.db.ticket,
    h.db.storageNode, h.db.snippet, h.db.commandRequest, h.db.setting, h.db.team, h.db.userStorageAccess]) {
    delegate.findMany.mockResolvedValue([]);
  }
  h.fetchTargetOutputTails.mockResolvedValue(new Map());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F9 — sign-out does not claim a revocation it could not write", () => {
  const post = (cookie: string, json = true) => signOutRoute(new Request("https://hub.test/api/auth/signout", {
    method: "POST", headers: { ...(json ? { accept: "application/json" } : {}), cookie },
  }));

  it("reports 503 revocationPending to a JSON caller, still clearing cookies and closing sockets", async () => {
    const { cookie, session } = await signIn(customerRow());
    h.getApiSession.mockResolvedValue(session);
    h.db.$transaction.mockRejectedValueOnce(new Error("database unavailable"));
    const response = await post(`${getSessionCookieName()}=${encodeURIComponent(cookie)}`);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ signedOut: false, revoked: false, revocationPending: true });
    const cleared = response.headers.getSetCookie();
    expect(cleared).toHaveLength(3);
    for (const header of cleared) expect(header).toContain("Max-Age=0");
    expect(h.publish).toHaveBeenCalledWith("u_1", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: sessionTokenHash(cookie) });
    expect(h.db.auditLog.create.mock.calls.at(-1)![0]).toMatchObject({ data: { action: "auth.signout", detail: { revocationPending: true } } });
    expect(h.revoked.size).toBe(0);
  });

  it("marks the redirect of a form post, and confirms a written revocation as before", async () => {
    const { cookie, session } = await signIn(customerRow());
    h.getApiSession.mockResolvedValue(session);
    h.db.$transaction.mockRejectedValueOnce(new Error("database unavailable"));
    const redirect = await post(`${getSessionCookieName()}=${encodeURIComponent(cookie)}`, false);
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get("x-session-revocation")).toBe("pending");

    const confirmed = await post(`${getSessionCookieName()}=${encodeURIComponent(cookie)}`);
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ signedOut: true });
    expect(h.revoked.size).toBe(1);
  });

  it("the menu button says so instead of leaving silently, then lets the user go", async () => {
    const original = window.location;
    const location = { href: "http://localhost/dashboard" };
    Object.defineProperty(window, "location", { configurable: true, value: location });
    try {
      h.apiPost.mockRejectedValueOnce(new ApiError(503, { signedOut: false, revoked: false, revocationPending: true, code: "DATABASE_ERROR" }));
      renderWithI18n(createElement(SignOutButton), { locale: "en" });
      fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Sign-out could not be confirmed");
      expect(location.href).toBe("http://localhost/dashboard");
      // This browser is signed out already: the next click only leaves.
      const retry = screen.getByRole("button", { name: "Sign out" });
      await waitFor(() => expect(retry).toBeEnabled());
      fireEvent.click(retry);
      await waitFor(() => expect(location.href).toBe("/login"));
      expect(h.apiPost).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F11 — signing out closes sockets opened before a customer switch", () => {
  it("binds sockets to the sign-in, not to the cookie string a switch re-signs", async () => {
    const row = adminRow();
    const { cookie } = await signIn(row, { currentTeamId: null });
    h.db.team.findUnique.mockResolvedValue({ id: "team_a", deletedAt: null });
    const { token: switched } = await reissueSessionForTeam(cookie, "team_a");
    expect(switched).not.toBe(cookie);
    expect(sessionTokenHash(switched)).toBe(sessionTokenHash(cookie));
    // Another sign-in of the same account keeps its own sockets.
    const { cookie: otherDevice } = await signIn(row, { currentTeamId: null });
    expect(sessionTokenHash(otherDevice)).not.toBe(sessionTokenHash(cookie));
  });

  it("delivers the sign-out of the switched cookie to a socket bound before the switch", async () => {
    const row = adminRow();
    const { cookie } = await signIn(row, { currentTeamId: null });
    h.db.team.findUnique.mockResolvedValue({ id: "team_a", deletedAt: null });
    const { token: switched } = await reissueSessionForTeam(cookie, "team_a");
    const boundBeforeSwitch = sessionTokenHash(cookie);
    const closed: string[] = [];
    const detach = onSessionSignout((_userId, tokenHash) => { if (tokenHash === boundBeforeSwitch) closed.push("terminal"); });
    try {
      h.getApiSession.mockResolvedValue({ userId: row.id, username: row.username, roles: ["admin"], currentTeamId: "team_a" });
      await signOutRoute(new Request("https://hub.test/api/auth/signout", {
        method: "POST", headers: { accept: "application/json", cookie: `${getSessionCookieName()}=${encodeURIComponent(switched)}` },
      }));
      const [userId, message] = h.publish.mock.calls[0]!;
      expect(deliverSessionSignout(userId as string, message)).toBe(true);
      expect(closed).toEqual(["terminal"]);
    } finally {
      detach();
    }
  });

  it("refuses to switch a cookie without a session id, and binds no socket of a sign-in to it", async () => {
    const row = adminRow();
    const { cookie } = await signIn(row, { currentTeamId: null });
    const [encoded] = cookie.split(".");
    const envelope = JSON.parse(Buffer.from(encoded!, "base64url").toString("utf8")) as Row;
    delete envelope.sid;
    const { createHmac } = await import("node:crypto");
    const legacyPayload = Buffer.from(JSON.stringify(envelope)).toString("base64url");
    const legacy = `${legacyPayload}.${createHmac("sha256", "dev-only-session-secret-change-me").update(legacyPayload).digest("base64url")}`;
    await expect(reissueSessionForTeam(legacy, null)).rejects.toThrow(/format/i);
    expect(sessionTokenHash(legacy)).not.toBe(sessionTokenHash(cookie));
    expect(sessionTokenHash("forged.value")).not.toBe(sessionTokenHash(legacy));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F12 — a pending second-factor challenge is spent once and cancelled on sign-out", () => {
  const payload = { userId: "u_1", username: "alice", roles: [] as SessionPayload["roles"], mustChangePassword: false, currentTeamId: null };
  beforeEach(() => {
    h.db.user.findUnique.mockResolvedValue(customerRow());
  });

  it("consumes the challenge when it is exchanged: a copied cookie cannot sign in again", async () => {
    const pending = await createPending2faToken(payload);
    const verified = await verifyPending2faToken(pending);
    expect(verified?.credentialBinding.pendingChallenge?.nonce).toMatch(/^[a-f0-9]{32}$/);
    await expect(createSessionToken(payload, { credentialBinding: verified!.credentialBinding })).resolves.toBeTypeOf("string");
    // The same verified challenge, replayed (or raced), mints nothing.
    await expect(createSessionToken(payload, { credentialBinding: verified!.credentialBinding })).rejects.toBeInstanceOf(AuthError);
    expect(await verifyPending2faToken(pending)).toBeNull();
  });

  it("cancels the signed challenge itself when the login is abandoned on sign-out", async () => {
    const pending = await createPending2faToken(payload);
    h.getApiSession.mockResolvedValue(null);
    const response = await signOutRoute(new Request("https://hub.test/api/auth/signout", {
      method: "POST", headers: { accept: "application/json", cookie: `${getPending2faCookieName()}=${encodeURIComponent(pending)}` },
    }));
    expect(await response.json()).toEqual({ signedOut: true });
    expect(await verifyPending2faToken(pending)).toBeNull();
    await expect(revokePending2faToken(pending)).resolves.toBe(true);
    expect(h.revoked.size).toBe(1);
  });

  it("reports an unconfirmed cancellation", async () => {
    const pending = await createPending2faToken(payload);
    h.getApiSession.mockResolvedValue(null);
    h.db.revokedSession.createMany.mockRejectedValueOnce(new Error("database unavailable"));
    const response = await signOutRoute(new Request("https://hub.test/api/auth/signout", {
      method: "POST", headers: { accept: "application/json", cookie: `${getPending2faCookieName()}=${encodeURIComponent(pending)}` },
    }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ revocationPending: true });
  });

  it("records nothing for a forged, expired or nonce-less challenge", async () => {
    const pending = await createPending2faToken(payload);
    const [encoded] = pending.split(".");
    const envelope = JSON.parse(Buffer.from(encoded!, "base64url").toString("utf8")) as Row;
    delete envelope.nonce;
    const { createHmac } = await import("node:crypto");
    const resigned = Buffer.from(JSON.stringify(envelope)).toString("base64url");
    const noNonce = `${resigned}.${createHmac("sha256", "dev-only-session-secret-change-me").update(resigned).digest("base64url")}`;
    expect(await verifyPending2faToken(noNonce)).toBeNull();
    expect(await revokePending2faToken(noNonce)).toBe(false);
    expect(await revokePending2faToken(`${encoded}.forged`)).toBe(false);
    expect(h.db.revokedSession.createMany).not.toHaveBeenCalled();
  });
});
