/**
 * Fable UX audit, wave 4A — regression tests for the Shard 2 findings (servers, quick services, remote
 * desktop, password, settings) and their UX polish.
 *
 *   S2-P2-1   Quick Services: a queued job was followed for 8 seconds, then forgotten; failures said nothing
 *   S2-P2-2   Add VPS / Add SSH key in the all-customers view failed only after the form was filled in
 *   S2-P2-3   the duplicate-host guard ignored the port and the kind of node
 *   S2-P2-5   Windows nodes took only a public IPv4 literal, even from a platform administrator
 *   S2-P2-6   every remote-desktop failure read "connection failed"
 *   S2-P2-7   a server transfer listed its blockers only after it was confirmed, and refused stale pages vaguely
 *   S2-P2-8   one SSH terminal per server; a connected shell closed on a misclick
 *   S2-P2-10  policy mistakes spent the five tries of the current password
 *   S2-P2-12  SMTP and Telegram could not be tested before the first real alert
 *   S2-P2-13  the approval-policy preview asked for raw server ids
 *   S2-P2-15  Turnstile could be turned on with a pair of keys that refuses every login
 *   polish    batch limit message, direct-gateway audit domain, login detail/username, 2FA paste, settings diff
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { screen, within } from "@testing-library/react";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    create: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    job: model(), team: model(), server: model(), setting: model(), user: model(), storageNode: model(),
    imageUpload: model(), agentFileCall: model(), auditLog: model(), quickService: model(),
  };
});
const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  createServerProfile: vi.fn(),
  createSshKey: vi.fn(),
  setServerDirectGatewayEnabled: vi.fn(),
  audit: vi.fn(async () => undefined),
  resolve: vi.fn(),
  impact: vi.fn(),
  bindings: vi.fn(),
  fileProxies: vi.fn(),
  pendingWrites: vi.fn(),
  sendEmail: vi.fn(),
  sendTelegram: vi.fn(),
  csrf: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(async () => undefined),
  dockerStatus: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/auth/authorization", () => ({ requirePermission: mocks.requirePermission, sessionHasPermission: () => true }));
vi.mock("@/lib/audit/service", () => ({ auditUserAction: mocks.audit, auditSystemAction: mocks.audit }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/server/service", () => ({
  createServerProfile: mocks.createServerProfile,
  createSshKey: mocks.createSshKey,
  deleteServerProfile: vi.fn(),
  setServerDirectGatewayEnabled: mocks.setServerDirectGatewayEnabled,
  toggleServerEnabled: vi.fn(),
  updateServerProfile: vi.fn(),
  listSshKeys: vi.fn(async () => []),
}));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (h: string) => h }));
vi.mock("@/lib/server/service-deletion-impact", async (original) => ({
  ...(await original<typeof import("@/lib/server/service-deletion-impact")>()),
  getServerDeletionImpact: mocks.impact,
  listServerStorageNodes: mocks.bindings,
  countActiveFileProxies: mocks.fileProxies,
}));
vi.mock("@/lib/storage/agent-file-queue", () => ({
  pendingFileWrites: mocks.pendingWrites,
  fileWriteFence: (serverId: string, jobId = "") => `file-agent-write:${serverId}:${jobId}`,
}));
vi.mock("@/lib/notification/service", async (original) => ({
  ...(await original<typeof import("@/lib/notification/service")>()),
  createNotification: mocks.notify,
}));
vi.mock("@/lib/notification/email", async (original) => ({
  ...(await original<typeof import("@/lib/notification/email")>()),
  sendEmail: mocks.sendEmail,
}));
vi.mock("@/lib/notification/telegram", async (original) => ({
  ...(await original<typeof import("@/lib/notification/telegram")>()),
  sendTelegramMessage: mocks.sendTelegram,
}));

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { browserT } from "@/lib/i18n/browser-translations";

const ADMIN = { userId: "u_admin", username: "admin", roles: ["admin"], currentTeamId: null, mustChangePassword: false, permissions: [] } as never;

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/* ── S2-P2-2 Add VPS / SSH key in the all-customers view ────────── */

describe("S2-P2-2 · a platform administrator picks the customer inside the create forms", () => {
  const server = { name: "node", host: "203.0.113.30", port: "22", username: "root", connectionType: "PASSWORD", password: "secret123", expectedTeamId: "" };

  beforeEach(() => {
    mocks.requirePermission.mockResolvedValue(ADMIN);
    mocks.createServerProfile.mockResolvedValue({ id: "srv_new", teamId: "team_a", enabled: true, onboardingWarnings: [] });
    mocks.createSshKey.mockResolvedValue({ id: "key_1" });
  });

  it("asks for the customer instead of failing after the form was filled, and creates for the one chosen", async () => {
    const { createServerAction, createSshKeyAction } = await import("@/app/servers/actions");
    const missing = await createServerAction(null, form(server));
    expect(missing.error).toBe(browserT("serversPage.action.createCustomerRequired", "zh"));
    expect(mocks.createServerProfile).not.toHaveBeenCalled();

    db.team.findFirst.mockResolvedValueOnce(null);
    expect((await createServerAction(null, form({ ...server, targetTeamId: "team_gone" }))).error).toBe(browserT("serversPage.action.createCustomerNotFound", "zh"));
    expect(db.team.findFirst).toHaveBeenCalledWith({ where: { id: "team_gone", deletedAt: null }, select: { id: true } });

    db.team.findFirst.mockResolvedValueOnce({ id: "team_a" });
    const created = await createServerAction(null, form({ ...server, targetTeamId: "team_a" }));
    expect(created.error).toBeUndefined();
    expect(mocks.createServerProfile).toHaveBeenCalledWith(expect.objectContaining({ host: "203.0.113.30" }), expect.objectContaining({ userId: "u_admin", currentTeamId: "team_a" }));
    // Filed under the customer it was created for.
    expect(mocks.audit).toHaveBeenCalledWith("u_admin", "server.create", expect.anything(), undefined, "team_a");

    db.team.findFirst.mockResolvedValueOnce({ id: "team_a" });
    await createSshKeyAction(null, form({ name: "deploy", privateKey: "PRIVATE", expectedTeamId: "", targetTeamId: "team_a" }));
    expect(mocks.createSshKey).toHaveBeenCalledWith(expect.objectContaining({ session: expect.objectContaining({ currentTeamId: "team_a" }) }));
  });

  it("ignores a chosen customer when one is active, and for anyone but a platform administrator", async () => {
    const { createServerAction } = await import("@/app/servers/actions");
    mocks.requirePermission.mockResolvedValue({ ...(ADMIN as object), currentTeamId: "team_b" });
    await createServerAction(null, form({ ...server, expectedTeamId: "team_b", targetTeamId: "team_a" }));
    expect(mocks.createServerProfile).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ currentTeamId: "team_b" }));

    mocks.requirePermission.mockResolvedValue({ userId: "u_op", username: "op", roles: ["operator"], currentTeamId: "team_c", mustChangePassword: false });
    await createServerAction(null, form({ ...server, expectedTeamId: "team_c", targetTeamId: "team_a" }));
    expect(mocks.createServerProfile).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ currentTeamId: "team_c" }));
    expect(db.team.findFirst).not.toHaveBeenCalled();
  });

  it("renders a required customer choice in the all-customers view", async () => {
    const { CreateTargetCustomerField } = await import("@/app/servers/create-target-customer");
    renderWithI18n(createElement("form", null, createElement(CreateTargetCustomerField, {
      target: { teamId: null, name: null, options: [{ id: "team_a", name: "Acme" }] },
    })), { locale: "en" });
    const select = screen.getByLabelText("Customer to create it for");
    expect(select).toBeRequired();
    expect(select).toHaveAttribute("name", "targetTeamId");
    expect(within(select).getByRole("option", { name: "Acme" })).toBeInTheDocument();
  });
});

/* ── UX polish ──────────────────────────────────────────────────── */

describe("Shard 2 polish", () => {
  it("says a batch over the limit is over the limit, not that nothing was selected", async () => {
    mocks.requirePermission.mockResolvedValue(ADMIN);
    const { batchToggleServerAction } = await import("@/app/servers/actions");
    const data = form({ enabled: "false" });
    for (let i = 0; i < 201; i++) data.append("serverIds", `srv_${i}`);
    const result = await batchToggleServerAction(null, data);
    expect(result.error).toBe(browserT("serversPage.action.batchTooMany", "zh", { count: 201, max: 200 }));
  });

  it("records no direct-gateway domain an HTTP gateway does not use", async () => {
    mocks.requirePermission.mockResolvedValue({ ...(ADMIN as object), currentTeamId: "team_a" });
    const { toggleDirectGatewayAction } = await import("@/app/servers/actions");
    await toggleDirectGatewayAction(null, form({ serverId: "srv_1", enabledDirectGateway: "true", directGatewayProtocol: "http", directGatewayDomain: "files.example.com" }));
    expect(mocks.audit).toHaveBeenCalledWith("u_admin", "server.direct_gateway.toggle", expect.objectContaining({ protocol: "http", publicDomain: null }), undefined, "team_a");
    await toggleDirectGatewayAction(null, form({ serverId: "srv_1", enabledDirectGateway: "true", directGatewayProtocol: "https", directGatewayDomain: "files.example.com" }));
    expect(mocks.audit).toHaveBeenLastCalledWith("u_admin", "server.direct_gateway.toggle", expect.objectContaining({ protocol: "https", publicDomain: "files.example.com" }), undefined, "team_a");
  });
});
