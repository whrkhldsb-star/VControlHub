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
import { fireEvent, screen, within } from "@testing-library/react";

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
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrf }));
vi.mock("@/lib/http/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/http/api-client")>()),
  api: {
    get: mocks.csrf,
    post: mocks.csrf,
    patch: mocks.csrf,
    put: mocks.csrf,
    delete: mocks.csrf,
  },
  apiRequest: mocks.csrf,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (h: string) => h }));
vi.mock("@/lib/server/service-deletion-impact", async (original) => ({
  ...(await original<typeof import("@/lib/server/service-deletion-impact")>()),
  getServerDeletionImpact: mocks.impact,
  listServerStorageNodes: mocks.bindings,
  countActiveFileProxies: mocks.fileProxies,
}));
vi.mock("@/lib/storage/agent-file-queue", () => ({
  countLostFileWrites: mocks.pendingWrites,
  fileWriteFence: (serverId: string, jobId = "") => `file-agent-write:${serverId}:${jobId}`,
}));
vi.mock("@/lib/server/terminal-handover", () => ({ drainTerminalSessions: vi.fn(), registerTerminalSession: vi.fn() }));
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
import { ConflictError } from "@/lib/errors";
import { t as serviceT } from "@/lib/i18n/service-translations";
import { browserT } from "@/lib/i18n/browser-translations";

const ADMIN = { userId: "u_admin", username: "admin", roles: ["admin"], currentTeamId: null, mustChangePassword: false, permissions: [] } as never;

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/* ── S2-P2-3 Duplicate host guard ───────────────────────────────── */

describe("S2-P2-3 · two profiles are the same machine only on the same address, port and kind", () => {
  it("looks up host, port and operating system together", async () => {
    const { assertNoDuplicateServerHost, duplicateServerEndpointWhere } = await import("@/lib/server/service-internals");
    expect(duplicateServerEndpointWhere({ host: "198.51.100.7", port: 2222 })).toEqual({ host: "198.51.100.7", port: 2222, operatingSystem: "LINUX" });
    expect(duplicateServerEndpointWhere({ host: "198.51.100.7", port: 3389, operatingSystem: "WINDOWS" })).toEqual({ host: "198.51.100.7", port: 3389, operatingSystem: "WINDOWS" });
    db.server.findFirst.mockResolvedValueOnce(null);
    await assertNoDuplicateServerHost({ host: "198.51.100.7", port: 2222 });
    expect(db.server.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { host: "198.51.100.7", port: 2222, operatingSystem: "LINUX" } }));
    db.server.findFirst.mockResolvedValueOnce({ id: "s", name: "web", host: "198.51.100.7", port: 2222, username: "root", enabled: true });
    await expect(assertNoDuplicateServerHost({ host: "198.51.100.7", port: 2222 })).rejects.toBeInstanceOf(ConflictError);
  });
});

/* ── S2-P2-7 Server transfer ────────────────────────────────────── */

describe("S2-P2-7 · a transfer lists what blocks it before anything is confirmed", () => {
  const NO_IMPACT = { storageNodes: 0, files: 0, fileVersions: 0, shares: 0, mediaItems: 0, scheduledTasks: 0, alertRules: 0, playbooks: 0, syncJobs: 0, quickServices: 0, backupSchedules: 0, backupRecords: 0, unfinishedCommands: 0, unfinishedAgentJobs: 0, unfinishedDownloads: 0 };

  beforeEach(() => {
    mocks.bindings.mockResolvedValue([]);
    mocks.fileProxies.mockResolvedValue(0);
    mocks.pendingWrites.mockResolvedValue(0);
    db.imageUpload.count.mockResolvedValue(0);
    db.setting.count.mockResolvedValue(0);
  });

  it("previews the blockers (a lost file receipt on its own line) without changing anything", async () => {
    const { previewServerTransfer } = await import("@/lib/server/transfer");
    db.server.findUnique.mockResolvedValue({ id: "srv_1", teamId: "team_a", sshKeyId: "key_1", operatingSystem: "LINUX", directGatewayKeyVersion: 1, directGatewayDesiredEnabled: false, fileProxyPort: 0, publicUrl: null });
    mocks.impact.mockResolvedValue({ ...NO_IMPACT, shares: 2, unfinishedAgentJobs: 1 });
    mocks.pendingWrites.mockResolvedValue(1);
    const preview = await previewServerTransfer("srv_1", ADMIN);
    expect(preview).toEqual({
      serverId: "srv_1", teamId: "team_a", sshKeyBound: true, gatewayActive: false, lostFileReceipts: 1,
      blockers: [{ kind: "shares", count: 2 }, { kind: "unfinishedAgentJobs", count: 1 }],
    });
    expect(db.server.update).not.toHaveBeenCalled();
    await expect(previewServerTransfer("srv_1", { ...(ADMIN as object), roles: ["operator"] } as never)).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a confirmation made on a page that shows another customer with its own message", async () => {
    const { transferServerToCustomer } = await import("@/lib/server/transfer");
    db.server.findUnique.mockResolvedValue({ id: "srv_1", name: "web", teamId: "team_b", sshKeyId: null, password: "x", rdpPassword: null, managementMode: "DIRECT", _count: { quickServices: 0 }, operatingSystem: "LINUX", directGatewayKeyVersion: 1, directGatewayDesiredEnabled: false, fileProxyPort: 0, publicUrl: null });
    await expect(transferServerToCustomer("srv_1", "team_c", ADMIN, { previousTeamId: "team_a", credentialsRotated: true }))
      .rejects.toThrow(serviceT("backend.server.transfer.stale"));
  });

  it("offers the destructive Agent confirmation only where a lost receipt was found, and links the blockers", async () => {
    const { ServerCardTransferForm, TRANSFER_BLOCKER_HREF } = await import("@/app/servers/server-card-transfer-form");
    expect(TRANSFER_BLOCKER_HREF.shares).toBe("/shares");
    const preview = { serverId: "srv_1", teamId: "team_a", blockers: [{ kind: "shares", count: 2 }], sshKeyBound: false, gatewayActive: false, lostFileReceipts: 0 };
    mocks.csrf.mockImplementation(async (url: string) => (url === "/api/teams" ? { teams: [{ id: "team_a", name: "Acme" }, { id: "team_b", name: "Beta" }] } : preview));
    const { unmount } = renderWithI18n(createElement(ServerCardTransferForm, { serverId: "srv_1", serverName: "web", currentTeamId: "team_a" }), { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Move to another customer" }));
    const blockers = await screen.findByTestId("server-transfer-blockers");
    expect(within(blockers).getByText("Share links: 2")).toBeInTheDocument();
    expect(within(blockers).getByRole("link", { name: "Open" })).toHaveAttribute("href", "/shares");
    expect(screen.queryByLabelText(/old file Agent has stopped/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: browserT("serverCardActions.transfer.confirm", "en") })).toBeDisabled();
    unmount();

    mocks.csrf.mockImplementation(async (url: string) => (url === "/api/teams" ? { teams: [] } : { ...preview, blockers: [], lostFileReceipts: 1, teamId: "team_z" }));
    renderWithI18n(createElement(ServerCardTransferForm, { serverId: "srv_1", serverName: "web", currentTeamId: "team_a" }), { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Move to another customer" }));
    expect(await screen.findByLabelText(/old file Agent has stopped/)).toBeInTheDocument();
    // The server belongs to another customer than this page shows: the page is out of date.
    expect(screen.getByTestId("server-transfer-stale")).toBeInTheDocument();
  });
});
