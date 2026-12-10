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
import { act, createElement } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";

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
vi.mock("@/lib/server/terminal-handover", () => ({ drainTerminalSessions: vi.fn(), registerTerminalSession: vi.fn() }));
vi.mock("@/lib/notification/service", async (original) => ({
  ...(await original<typeof import("@/lib/notification/service")>()),
  createNotification: mocks.notify,
}));
vi.mock("@/lib/quick-service/docker-cli", async (original) => ({
  ...(await original<typeof import("@/lib/quick-service/docker-cli")>()),
  getDockerEnvironmentStatusFor: mocks.dockerStatus,
}));
vi.mock("@/lib/notification/email", async (original) => ({
  ...(await original<typeof import("@/lib/notification/email")>()),
  sendEmail: mocks.sendEmail,
}));
vi.mock("@/lib/notification/telegram", async (original) => ({
  ...(await original<typeof import("@/lib/notification/telegram")>()),
  sendTelegramMessage: mocks.sendTelegram,
}));
// The workbench's panels are xterm and Guacamole; the close confirmation is what is under test. A panel hands
// its handle over the way the real one does (a function component's ref is attached by useImperativeHandle).
vi.mock("@/components/ssh-terminal-panel", async () => {
  const React = await import("react");
  return {
    SshTerminalPanel: (props: { serverId: string; ref?: React.Ref<{ endSession(): void }> }) => {
      React.useImperativeHandle(props.ref, () => ({ endSession: () => undefined }), []);
      return React.createElement("div", { "data-testid": `panel-${props.serverId}` });
    },
  };
});
vi.mock("@/components/remote-desktop-panel", () => ({
  RemoteDesktopPanel: (props: { serverId: string }) => createElement("div", { "data-testid": `rdp-${props.serverId}` }),
}));

import { renderHookWithI18n, renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ConflictError } from "@/lib/errors";
import { t as serviceT } from "@/lib/i18n/service-translations";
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

/* ── S2-P2-1 Quick Services ─────────────────────────────────────── */

describe("S2-P2-1 · a queued quick-service job is followed to its end", () => {
  it("reads job states within the caller's scope, with the reason only for the job's requester or an administrator", async () => {
    const { readQuickServiceJobStates } = await import("@/lib/quick-service/job-worker");
    db.job.findMany.mockResolvedValue([
      { id: "job_mine", status: "FAILED", payload: { action: "install", slug: "alist" }, errorMessage: "pull access denied", createdBy: "u_1" },
      { id: "job_theirs", status: "FAILED", payload: { action: "stop", slug: "gitea" }, errorMessage: "secret output", createdBy: "u_2" },
      { id: "job_run", status: "RUNNING", payload: { action: "update", slug: "ghost" }, errorMessage: null, createdBy: "u_1" },
    ]);
    const states = await readQuickServiceJobStates(["job_mine", "job_theirs", "job_run", "bad id!", "job_mine"], {
      userId: "u_1", seesEveryError: false, scope: { teamId: "team_a" },
    });
    expect(states).toEqual([
      { id: "job_mine", status: "failed", action: "install", slug: "alist", error: "pull access denied" },
      { id: "job_theirs", status: "failed", action: "stop", slug: "gitea", error: null },
      { id: "job_run", status: "running", action: "update", slug: "ghost", error: null },
    ]);
    // Only well-formed ids, once each, of quick-service jobs inside the scope.
    expect(db.job.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ id: { in: ["job_mine", "job_theirs", "job_run"] }, type: "quick_service.lifecycle" }, { teamId: "team_a" }] },
    }));
    await expect(readQuickServiceJobStates([], { userId: "u_1", seesEveryError: true, scope: {} })).resolves.toEqual([]);
  });

  it("points the failure notice at the node, the app and its job", async () => {
    const { quickServiceInstallFailureUrl } = await import("@/lib/quick-service/service-lifecycle-install");
    expect(quickServiceInstallFailureUrl("alist", { kind: "remote", serverId: "srv_1", endpoint: {} } as never, "job_9"))
      .toBe("/quick-services?server=srv_1&failed=alist&task=job%3Ajob_9");
    expect(quickServiceInstallFailureUrl("alist", { kind: "local" })).toBe("/quick-services?failed=alist");
  });

  it("also tells the requester when a queued install stops before any container exists", async () => {
    const { installService } = await import("@/lib/quick-service/service-lifecycle-install");
    const template = {
      slug: "demo", name: "Demo", category: "other", icon: "pkg", description: "", image: "example/demo:latest",
      defaultPort: 12345, path: "/", envJson: {}, volumesJson: [],
    };
    const lease = (signal = new AbortController().signal) => ({ jobId: "job_7", workerId: "quick-service-worker", attempts: 1, signal });
    db.quickService.findUnique.mockResolvedValue(null);

    // No Docker on the node.
    mocks.dockerStatus.mockResolvedValueOnce({ available: false, running: false, version: null, message: "docker: command not found", installHint: "Install Docker" });
    await expect(installService({ template, userId: "u_1", lease: lease() })).rejects.toThrow("docker: command not found");
    expect(mocks.notify).toHaveBeenLastCalledWith(expect.objectContaining({
      userId: "u_1",
      notice: expect.objectContaining({ code: "quickServiceInstallFailed" }),
      actionUrl: "/quick-services?failed=demo&task=job%3Ajob_7",
    }));

    // The port is already taken by another app on the node.
    mocks.notify.mockClear();
    mocks.dockerStatus.mockResolvedValueOnce({ available: true, running: true, version: "27", message: null, installHint: null });
    db.quickService.findMany.mockResolvedValueOnce([{ port: 12345, extraPortsJson: "[]" }]);
    await expect(installService({ template, userId: "u_1", customPort: 12345 })).rejects.toThrow(serviceT("backend.quick-service.portInUseOnTarget", { port: 12345 }));
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ actionUrl: "/quick-services?failed=demo" }));

    // An attempt that lost its job reports nothing: the job is no longer its own.
    mocks.notify.mockClear();
    const lost = new AbortController();
    lost.abort(new Error("lease lost"));
    mocks.dockerStatus.mockResolvedValueOnce({ available: false, running: false, version: null, message: "docker: command not found", installHint: "Install Docker" });
    await expect(installService({ template, userId: "u_1", lease: lease(lost.signal) })).rejects.toThrow("lease lost");
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("keeps the card busy until the worker finishes, then says how it ended (with the reason and the task)", async () => {
    vi.useFakeTimers();
    const { useQuickServiceActions } = await import("@/app/quick-services/use-quick-service-actions");
    const fetchCatalog = vi.fn(async () => undefined);
    const states: Array<{ id: string; status: string; action: string; slug: string; error: string | null }> = [];
    const fetchJobStates = vi.fn(async () => states.map((state) => ({ ...state })) as never);
    mocks.csrf.mockResolvedValue({ success: true, queued: true, jobId: "j1", taskId: "job:j1", status: "PENDING" });
    const { result } = renderHookWithI18n(() => useQuickServiceActions({ fetchCatalog, fetchSources: async () => undefined, fetchJobStates }), { locale: "en" });
    await act(async () => { await result.current.doInstall({ action: "install", item: { slug: "alist", name: "AList", defaultPort: 5244, port: null }, port: 5244 }); });
    expect(result.current.isBusy("alist")).toBe(true);
    expect(result.current.pendingJobs).toEqual([expect.objectContaining({ jobId: "j1", slug: "alist", action: "install" })]);

    // Still waiting long after the old 8-second refreshes stopped: the card stays busy.
    states.push({ id: "j1", status: "pending", action: "install", slug: "alist", error: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(result.current.isBusy("alist")).toBe(true);

    states[0] = { id: "j1", status: "failed", action: "install", slug: "alist", error: "port is already allocated" };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(result.current.isBusy("alist")).toBe(false);
    expect(fetchCatalog).toHaveBeenCalled();
    const toast = document.body.textContent ?? "";
    expect(toast).toContain("AList: install failed: port is already allocated");
  });

  it("stops following a job after a bounded time and says it is still running", async () => {
    vi.useFakeTimers();
    const { useQuickServiceActions, JOB_TRACK_MAX_MS } = await import("@/app/quick-services/use-quick-service-actions");
    const fetchJobStates = vi.fn(async () => [{ id: "j2", status: "running", action: "stop", slug: "gitea", error: null }] as never);
    mocks.csrf.mockResolvedValue({ success: true, queued: true, jobId: "j2", taskId: "job:j2" });
    const { result } = renderHookWithI18n(() => useQuickServiceActions({ fetchCatalog: async () => undefined, fetchSources: async () => undefined, fetchJobStates }), { locale: "en" });
    await act(async () => { await result.current.doAction("gitea", "stop", "Gitea"); });
    expect(result.current.isBusy("gitea")).toBe(true);
    // The first look after the limit lets go (looks run every 3 s); its notice is still on screen.
    await act(async () => { await vi.advanceTimersByTimeAsync(JOB_TRACK_MAX_MS + 4_000); });
    expect(result.current.isBusy("gitea")).toBe(false);
    expect(document.body.textContent).toContain("Gitea: stop is still running");
  });

  it("shows an install still waiting for the worker as queued, on the Installed tab", async () => {
    const { buildQuickServiceViewModel } = await import("@/app/quick-services/quick-services-shared");
    const item = (slug: string, status: string) => ({ slug, name: slug, category: "storage", icon: "", description: "", image: "", defaultPort: 1, internalPort: null, path: "/", status, id: null, containerId: null, port: null, error: null, source: "local" });
    const view = buildQuickServiceViewModel([item("alist", "queued"), item("gitea", "available"), item("ghost", "running")], [], "installed", "");
    expect(view.installed.map((entry) => entry.slug)).toEqual(["alist", "ghost"]);
    expect(view.grouped.storage!.map((entry) => entry.slug)).toEqual(["alist", "ghost"]);
  });

  it("lets a long card error be read whole, and gives an installed app in the recommended rail a way to it", async () => {
    const { ServiceCard } = await import("@/app/quick-services/quick-service-card");
    const onManage = vi.fn();
    const base = { slug: "alist", name: "AList", icon: "", image: "xhofe/alist", description: "", category: "storage", defaultPort: 5244, port: 5244, source: "local" };
    const noop = () => undefined;
    const handlers = { onInstall: noop, onStart: noop, onStop: noop, onUpdate: noop, onSync: noop, onUninstall: noop, accessHost: "" };
    const longError = `docker: Error response from daemon: ${"x".repeat(120)} port is already allocated`;
    const { unmount } = renderWithI18n(createElement(ServiceCard, { ...handlers, item: { ...base, status: "error", error: longError }, tab: "installed", busy: false }), { locale: "en" });
    expect(screen.getByTestId("quick-service-card-error")).toHaveClass("line-clamp-2");
    fireEvent.click(screen.getByRole("button", { name: "Show full error" }));
    expect(screen.getByTestId("quick-service-card-error")).not.toHaveClass("line-clamp-2");
    unmount();

    renderWithI18n(createElement(ServiceCard, { ...handlers, item: { ...base, status: "running", error: null }, tab: "store", busy: false, onManage }), { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Manage AList among installed apps" }));
    expect(onManage).toHaveBeenCalled();
  });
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

/* ── S2-P2-5 Windows hosts ──────────────────────────────────────── */

describe("S2-P2-5 · where a Windows node may point depends on who registered it", () => {
  it("keeps a customer's node on a public IPv4 literal", async () => {
    const { assertRdpHostAllowed } = await import("@/lib/rdp/protocol");
    expect(() => assertRdpHostAllowed("203.0.113.79", "CUSTOMER")).not.toThrow();
    for (const host of ["10.0.0.5", "192.168.1.20", "2001:db8::1", "win.example.com", "100.64.0.9"]) {
      expect(() => assertRdpHostAllowed(host, "CUSTOMER")).toThrow(serviceT("backend.rdp.publicHost"));
    }
  });

  it("lets a platform node be private, VPN, IPv6 or a name — never the hub itself or a metadata address", async () => {
    const { assertRdpHostAllowed, rdpProfileSchema } = await import("@/lib/rdp/protocol");
    for (const host of ["10.0.0.5", "192.168.1.20", "100.64.0.9", "fd12:3456::10", "2606:4700::1111", "[2606:4700::1111]", "win-01.corp.example", "203.0.113.79"]) {
      expect(() => assertRdpHostAllowed(host, "PLATFORM")).not.toThrow();
    }
    for (const host of ["127.0.0.1", "::1", "169.254.169.254", "fe80::1", "fd00:ec2::254", "0.0.0.0", "localhost", "a.localhost", "bad host", "-x", "http://x"]) {
      expect(() => assertRdpHostAllowed(host, "PLATFORM")).toThrow();
    }
    // The profile schema checks the address syntax only (and drops IPv6 brackets).
    expect(rdpProfileSchema.parse({ name: "Win", host: "[fd12::5]", username: "Admin", password: "x" }).host).toBe("fd12::5");
    expect(rdpProfileSchema.safeParse({ name: "Win", host: "win.corp.example", username: "Admin", password: "x" }).success).toBe(true);
    expect(rdpProfileSchema.safeParse({ name: "Win", host: "a b", username: "Admin", password: "x" }).success).toBe(false);
  });

  it("checks what a platform node's host name resolves to before each connection", async () => {
    const { assertRdpHostResolvesSafely } = await import("@/lib/rdp/protocol");
    mocks.resolve.mockResolvedValueOnce([{ address: "10.1.2.3" }]);
    await expect(assertRdpHostResolvesSafely("win.corp.example", "PLATFORM")).resolves.toBeUndefined();
    mocks.resolve.mockResolvedValueOnce([{ address: "10.1.2.3" }, { address: "127.0.0.1" }]);
    await expect(assertRdpHostResolvesSafely("win.corp.example", "PLATFORM")).rejects.toThrow(serviceT("backend.rdp.hostNotAllowed"));
    mocks.resolve.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(assertRdpHostResolvesSafely("nowhere.example", "PLATFORM")).rejects.toThrow(serviceT("backend.rdp.hostUnresolvable", { host: "nowhere.example" }));
    // A literal is not looked up.
    mocks.resolve.mockClear();
    await assertRdpHostResolvesSafely("10.0.0.5", "PLATFORM");
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("looks the name up for each new connection, not on every check of a running desktop", async () => {
    const { getRdpServer } = await import("@/lib/rdp/tickets");
    const node = {
      id: "w1", host: "win.corp.example", port: 3389, origin: "PLATFORM", operatingSystem: "WINDOWS", enabled: true,
      rdpPassword: "sealed", rdpIgnoreCertificate: false, rdpCertificateSha256: null,
    };
    db.server.findFirst.mockResolvedValue(node);
    mocks.resolve.mockRejectedValueOnce(new Error("EAI_AGAIN"));
    await expect(getRdpServer("w1", ADMIN)).rejects.toThrow(serviceT("backend.rdp.hostUnresolvable", { host: "win.corp.example" }));
    // The 5-second revalidation of a live desktop keeps the address rule but a passing DNS failure does not end it.
    await expect(getRdpServer("w1", ADMIN, { resolveHost: false })).resolves.toBe(node);
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    db.server.findFirst.mockResolvedValue({ ...node, host: "127.0.0.1" });
    await expect(getRdpServer("w1", ADMIN, { resolveHost: false })).rejects.toThrow(serviceT("backend.rdp.hostNotAllowed"));
    db.server.findFirst.mockReset();
  });
});

/* ── S2-P2-6 Remote-desktop failures ────────────────────────────── */

describe("S2-P2-6 · each remote-desktop failure is said for what it is", () => {
  it("passes guacd's upstream statuses on and tells a certificate failure apart", async () => {
    const { upstreamFailureStatus, preSessionFailureStatus } = await import("@/lib/rdp/ws");
    const { ForbiddenError, NotFoundError } = await import("@/lib/errors");
    expect(upstreamFailureStatus("519", "Unable to connect to RDP server.")).toBe("519");
    expect(upstreamFailureStatus("514", "Server timeout")).toBe("514");
    expect(upstreamFailureStatus("515", "TLS handshake failed: certificate verification failed")).toBe(String(0x0a07));
    expect(upstreamFailureStatus("517", "Conflict")).toBe("512");
    expect(preSessionFailureStatus("auth", new Error("Denied"), false)).toBe(String(0x0a03));
    expect(preSessionFailureStatus("ticket", new ForbiddenError(), false)).toBe(String(0x0a04));
    expect(preSessionFailureStatus("ticket", new NotFoundError(), false)).toBe(String(0x0a03));
    expect(preSessionFailureStatus("gateway", new Error("down"), false)).toBe(String(0x0a05));
    expect(preSessionFailureStatus("setup", new Error("Gateway full"), true)).toBe(String(0x0a06));
  });

  it("has a sentence with a hint for each, in both languages", () => {
    for (const key of ["rdp.error.unreachable", "rdp.error.refused", "rdp.error.timeout", "rdp.error.upstream", "rdp.error.certificate",
      "rdp.error.notPermitted", "rdp.error.ticketExpired", "rdp.error.gatewayDown", "rdp.error.gatewayFull"]) {
      expect(browserT(key, "en")).not.toBe(key);
      expect(browserT(key, "zh")).not.toBe(key);
    }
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

/* ── S2-P2-8 SSH sessions ───────────────────────────────────────── */

describe("S2-P2-8 · another shell on the same server, and no misclick that ends a live one", () => {
  it("opens a new tab for New session and still focuses the open one by default", async () => {
    const { INITIAL_TERMINAL_STATE, terminalReducer } = await import("@/app/servers/ssh-terminal-context");
    const server = { serverId: "srv_1", serverName: "web", host: "203.0.113.1:22" };
    let state = terminalReducer(INITIAL_TERMINAL_STATE, { type: "open", kind: "ssh", server });
    state = terminalReducer(state, { type: "open", kind: "ssh", server });
    expect(state.tabs).toHaveLength(1);
    state = terminalReducer(state, { type: "open", kind: "ssh", server, newSession: true });
    state = terminalReducer(state, { type: "open", kind: "ssh", server, newSession: true });
    expect(state.tabs.map((tab) => tab.sessionOrdinal ?? 1)).toEqual([1, 2, 3]);
    expect(state.tabs.slice(1).every((tab) => tab.freshSession)).toBe(true);
    expect(state.activeTabIndex).toBe(2);
    // A remote desktop stays one per server.
    state = terminalReducer(state, { type: "open", kind: "rdp", server });
    state = terminalReducer(state, { type: "open", kind: "rdp", server, newSession: true });
    expect(state.tabs.filter((tab) => tab.kind === "rdp")).toHaveLength(1);
  });

  it("asks before closing a connected SSH tab and sets the stored resume id aside for a new session", async () => {
    const { SshTerminalManager, closingEndsLiveShell } = await import("@/components/ssh-terminal-manager");
    expect(closingEndsLiveShell({ kind: "ssh", status: "connected" })).toBe(true);
    expect(closingEndsLiveShell({ kind: "ssh", status: "error" })).toBe(false);
    expect(closingEndsLiveShell({ kind: "rdp", status: "connected" })).toBe(false);
    window.sessionStorage.setItem("ssh-terminal-resume:srv_1", "a".repeat(32));
    const onTabClose = vi.fn();
    renderWithI18n(createElement(SshTerminalManager, {
      tabs: [
        { id: "t1", serverId: "srv_1", serverName: "web", host: "h", status: "connected" },
        { id: "t2", serverId: "srv_1", serverName: "web", host: "h", status: "connecting", sessionOrdinal: 2, freshSession: true },
      ],
      activeTabIndex: 0, onTabSelect: vi.fn(), onTabClose, onClose: vi.fn(), onStatusChange: vi.fn(),
    }), { locale: "en" });
    // The new session never resumes the first tab's shell.
    expect(window.sessionStorage.getItem("ssh-terminal-resume:srv_1")).toBeNull();
    expect(screen.getByTestId("ssh-terminal-session-ordinal")).toHaveTextContent("2");
    const [firstClose] = screen.getAllByRole("button", { name: /Close web tab/ });
    fireEvent.click(firstClose!);
    expect(onTabClose).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Close session" }));
    expect(onTabClose).toHaveBeenCalledWith(0);
  });
});

/* ── S2-P2-10 Forced password change ────────────────────────────── */

describe("S2-P2-10 · only a wrong current password spends one of the tries", () => {
  beforeEach(() => {
    db.setting.findUnique.mockResolvedValue(null);
  });

  it("refuses the policy, a mismatch and the temporary password before any try is spent", async () => {
    const { precheckPasswordChange } = await import("@/lib/auth/service");
    db.user.findUnique.mockResolvedValue({ mustChangePassword: true });
    await expect(precheckPasswordChange({ currentPassword: "Temp1234", newPassword: "Temp1234", confirmPassword: "Temp1234" }, { userId: "u" }))
      .resolves.toBe(serviceT("backend.auth.temporaryPasswordReused"));
    await expect(precheckPasswordChange({ currentPassword: "Temp1234", newPassword: "lowercase1", confirmPassword: "lowercase1" }, { userId: "u" }))
      .resolves.toBe(serviceT("backend.password.uppercase"));
    await expect(precheckPasswordChange({ currentPassword: "Temp1234", newPassword: "Abcdefgh1", confirmPassword: "Abcdefgh2" }, { userId: "u" }))
      .rejects.toThrow();
    await expect(precheckPasswordChange({ currentPassword: "Temp1234", newPassword: "Abcdefgh1", confirmPassword: "Abcdefgh1" }, { userId: "u" }))
      .resolves.toBeNull();
  });

  it("charges a try only when it fails, and refuses the sixth failure in the window", async () => {
    const { reservePasswordChangeAttempt } = await import("@/lib/auth/service");
    const user = `u_${Math.random().toString(36).slice(2)}`;
    for (let i = 0; i < 10; i++) {
      const attempt = await reservePasswordChangeAttempt(user);
      await attempt!.settle(false);
    }
    for (let i = 0; i < 5; i++) {
      const attempt = await reservePasswordChangeAttempt(user);
      expect(attempt).not.toBeNull();
      await attempt!.settle(true);
    }
    await expect(reservePasswordChangeAttempt(user)).resolves.toBeNull();
  });

  it("lists the platform's rules, and the temporary-password rule only for a forced change", async () => {
    const { passwordPolicyRules } = await import("@/app/account/password/policy-rules");
    const policy = { minLength: 12, requireUppercase: true, requireNumber: false, requireSpecial: true };
    expect(passwordPolicyRules(policy, "en", true)).toEqual([
      "At least 12 characters", "At least one uppercase letter", "At least one special character (such as !@#$%)", "Different from the temporary password",
    ]);
    expect(passwordPolicyRules(policy, "en", false)).toHaveLength(3);
  });
});

/* ── S2-P2-12 Notification channel test ─────────────────────────── */

describe("S2-P2-12 · SMTP and Telegram can be tested with the values on the page", () => {
  const stored = [
    { key: "smtp.host", value: "smtp.example.com" }, { key: "smtp.port", value: "587" }, { key: "smtp.user", value: "alerts" },
    { key: "smtp.pass", value: "stored-pass" }, { key: "smtp.from", value: "hub@example.com" },
    { key: "telegram.botToken", value: "123456:stored-token" }, { key: "telegram.chatId", value: "-100200" },
  ];

  beforeEach(() => {
    db.setting.findMany.mockResolvedValue(stored);
  });

  it("sends a test mail with unsaved values, the stored password only to the server it was saved for", async () => {
    const { testNotificationChannel } = await import("@/lib/settings/service");
    mocks.sendEmail.mockResolvedValue({ accepted: ["ops@example.com"], rejected: [] });
    const sameServer = await testNotificationChannel("smtp", { "smtp.pass": "***", "smtp.alertRecipients": "ops@example.com" }, { username: "admin" });
    expect(sameServer).toEqual({ ok: true, delivered: ["ops@example.com"], failed: [] });
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: ["ops@example.com"] }), expect.objectContaining({ enabled: true, host: "smtp.example.com", pass: "stored-pass" }));

    await expect(testNotificationChannel("smtp", { "smtp.host": "evil.example", "smtp.pass": "***", "smtp.alertRecipients": "ops@example.com" }, { username: "admin" }))
      .rejects.toThrow(serviceT("backend.settings.testChannel.retypeSmtpPassword"));
    await expect(testNotificationChannel("smtp", { "smtp.alertRecipients": "" }, { username: "admin" }))
      .rejects.toThrow(serviceT("backend.settings.testChannel.noRecipients"));

    mocks.sendEmail.mockRejectedValueOnce(new Error("Invalid login: 535 stored-pass rejected"));
    const failed = await testNotificationChannel("smtp", { "smtp.pass": "***", "smtp.alertRecipients": "ops@example.com" }, { username: "admin" });
    // The transport's reason, never the credential.
    expect(failed).toEqual({ ok: false, delivered: [], failed: [], error: "Invalid login: 535 *** rejected" });
  });

  it("sends a Telegram test to each chat id and says which refused it", async () => {
    const { testNotificationChannel } = await import("@/lib/settings/service");
    mocks.sendTelegram.mockImplementation(async (chatId: string) => {
      if (chatId === "@missing") throw new Error("Telegram API error: chat not found (123456:stored-token)");
      return { chatId };
    });
    const result = await testNotificationChannel("telegram", { "telegram.botToken": "***", "telegram.chatId": "-100200, @missing" }, { username: "admin" });
    expect(result).toEqual({ ok: false, delivered: ["-100200"], failed: [{ target: "@missing", reason: "Telegram API error: chat not found (***)" }] });
    expect(mocks.sendTelegram).toHaveBeenCalledWith("-100200", expect.any(String), { botToken: "123456:stored-token" });
  });

  it("shows the outcome next to the section's Send test button", async () => {
    const { ChannelTestPanel } = await import("@/app/settings/settings-section-extras");
    mocks.csrf.mockResolvedValueOnce({ ok: true, delivered: ["ops@example.com"], failed: [] });
    renderWithI18n(createElement(ChannelTestPanel, { channel: "smtp", settings: { "smtp.host": "smtp.example.com", "smtp.pass": "***", "other.key": "x" } }), { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Send test" }));
    expect(await screen.findByText("Test message sent to ops@example.com")).toBeInTheDocument();
    const body = JSON.parse(String(mocks.csrf.mock.calls[0]![1].body));
    expect(body.channel).toBe("smtp");
    expect(body.values).not.toHaveProperty("other.key");
  });
});

/* ── S2-P2-13 Approval-policy preview ───────────────────────────── */

describe("S2-P2-13 · servers are found by name, customer or tag, and an edited draft survives", () => {
  it("matches every word against name, address, customer and tags", async () => {
    const { matchPreviewServers, draftChanged } = await import("@/app/settings/approval-overrides-section");
    const servers = [
      { id: "a", name: "web-1", host: "10.0.0.1", teamName: "Acme", policyTags: ["prod"] },
      { id: "b", name: "db-1", host: "10.0.0.2", teamName: "Beta", policyTags: ["prod", "pci"] },
    ];
    expect(matchPreviewServers(servers, "prod").map((server) => server.id)).toEqual(["a", "b"]);
    expect(matchPreviewServers(servers, "prod beta").map((server) => server.id)).toEqual(["b"]);
    expect(matchPreviewServers(servers, "prod", new Set(["a"])).map((server) => server.id)).toEqual(["b"]);
    expect(matchPreviewServers(servers, "  ")).toEqual([]);
    const draft = { id: "r", version: 1, scope: "customer" as const, teamId: "t", serverTag: "", commandApprovalPolicy: "" as const, aiCommandApprovalPolicy: "" as const, deployApprovalPolicy: "" as const, aiMaxAutomationMode: "" as const, aiFullAutoAllowCritical: "" as const, description: "", enabled: true };
    expect(draftChanged(draft, { ...draft })).toBe(false);
    expect(draftChanged({ ...draft, description: "typed" }, draft)).toBe(true);
  });
});

/* ── S2-P2-15 Turnstile ─────────────────────────────────────────── */

describe("S2-P2-15 · Turnstile is turned on only with a pair of keys seen to work", () => {
  it("asks for a proof when the pair in force would change to an active one", async () => {
    const { turnstileProbeNeeded } = await import("@/lib/auth/turnstile");
    const off = { siteKey: "", secretKey: "" };
    expect(turnstileProbeNeeded(off, { siteKey: "0xSITE", secretKey: "0xSECRET" })).toBe(true);
    expect(turnstileProbeNeeded({ siteKey: "0xSITE", secretKey: "0xSECRET" }, { siteKey: "0xNEW", secretKey: "0xSECRET" })).toBe(true);
    expect(turnstileProbeNeeded({ siteKey: "0xSITE", secretKey: "0xSECRET" }, { siteKey: "0xSITE", secretKey: "0xSECRET" })).toBe(false);
    // Turning it off (either key cleared) never needs one.
    expect(turnstileProbeNeeded({ siteKey: "0xSITE", secretKey: "0xSECRET" }, { siteKey: "", secretKey: "0xSECRET" })).toBe(false);
    const { turnstileProbeRequired } = await import("@/app/settings/settings-section-extras");
    expect(turnstileProbeRequired({ "security.turnstileSiteKey": "0xNEW", "security.turnstileSecretKey": "***" }, { "security.turnstileSiteKey": "0xOLD", "security.turnstileSecretKey": "***" })).toBe(true);
    expect(turnstileProbeRequired({ "security.turnstileSiteKey": "0xOLD", "security.turnstileSecretKey": "***" }, { "security.turnstileSiteKey": "0xOLD", "security.turnstileSecretKey": "***" })).toBe(false);
  });

  it("verifies the browser's token with the candidate secret and fails closed when Cloudflare cannot answer", async () => {
    const { verifyTurnstileProbe } = await import("@/lib/auth/turnstile");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(verifyTurnstileProbe({ siteKey: "0xSITE", secretKey: " 0xSECRET " }, "token")).resolves.toEqual({ ok: true });
    const sent = fetchMock.mock.calls[0] as unknown as [string, { body: URLSearchParams }];
    expect(sent[1].body.get("secret")).toBe("0xSECRET");
    expect(sent[1].body.get("response")).toBe("token");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] })));
    await expect(verifyTurnstileProbe({ siteKey: "0xSITE", secretKey: "0xOTHER" }, "token")).resolves.toEqual({ ok: false, reason: "rejected", codes: "invalid-input-response" });
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(verifyTurnstileProbe({ siteKey: "0xSITE", secretKey: "0xSECRET" }, "token")).resolves.toEqual({ ok: false, reason: "unreachable" });
    await expect(verifyTurnstileProbe({ siteKey: "0xSITE", secretKey: "0xSECRET" }, "")).resolves.toEqual({ ok: false, reason: "missing" });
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

  it("keeps the typed user name across a refused sign-in, in this tab only", async () => {
    const { LoginUsernameField, REMEMBERED_LOGIN_USERNAME_KEY } = await import("@/app/login/login-username-field");
    const page = (restore: boolean) => renderWithI18n(createElement("form", null,
      createElement(LoginUsernameField, { label: "User name", placeholder: "", restoreAfterFailure: restore }),
      createElement("input", { name: "password", "aria-label": "Password" })));
    const first = page(false);
    const input = screen.getByLabelText("User name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "alice " } });
    fireEvent.submit(input.form!);
    expect(window.sessionStorage.getItem(REMEMBERED_LOGIN_USERNAME_KEY)).toBe("alice");
    first.unmount();

    page(true);
    await waitFor(() => expect(screen.getByLabelText("User name")).toHaveValue("alice"));
    expect(screen.getByLabelText("Password")).toHaveFocus();
  });

  it("takes a pasted 2FA code with spaces", async () => {
    const { normalizeSetupCode } = await import("@/components/two-factor-settings");
    expect(normalizeSetupCode("123 456")).toBe("123456");
    expect(normalizeSetupCode(" 123-456 ")).toBe("123456");
    expect(normalizeSetupCode("1234567")).toBe("123456");
  });

  it("disables Save with nothing to save and names select and switch values in the diff", async () => {
    const { SaveButtonWithDiff, renderDiffValue } = await import("@/app/settings/settings-save-confirm");
    const t = (key: string) => browserT(key, "en");
    const options = [{ value: "high_risk", labelKey: "settingsClient.option.approval.high_risk" }];
    expect(renderDiffValue("high_risk", t, 60, "select", options)).toBe(browserT("settingsClient.option.approval.high_risk", "en"));
    expect(renderDiffValue("true", t, 60, "switch")).toBe("On");
    expect(renderDiffValue("false", t, 60, "switch")).toBe("Off");
    expect(renderDiffValue("secret", t, 60, "password")).toBe(browserT("settingsClient.maskedSecret", "en"));
    const props = { expanded: false, onToggleExpand: vi.fn(), saving: false, onClick: vi.fn() };
    const { rerender } = renderWithI18n(createElement(SaveButtonWithDiff, { ...props, pendingChanges: [] }), { locale: "en" });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    rerender(createElement(SaveButtonWithDiff, { ...props, pendingChanges: [{ key: "k", labelKey: "l", oldValue: "a", newValue: "b", riskLevel: "low", sectionId: "s", fieldType: "text" }] }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
});
