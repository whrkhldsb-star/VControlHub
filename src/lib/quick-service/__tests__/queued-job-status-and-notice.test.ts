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
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/auth/authorization", () => ({ requirePermission: mocks.requirePermission, sessionHasPermission: () => true }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.audit, auditSystemAction: mocks.audit }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (h: string) => h }));
vi.mock("@/lib/storage/agent-file-queue", () => ({
  countLostFileWrites: mocks.pendingWrites,
  fileWriteFence: (serverId: string, jobId = "") => `file-agent-write:${serverId}:${jobId}`,
}));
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
vi.mock("@/lib/settings/telegram-transport", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/settings/telegram-transport")>(), sendTelegramMessage: mocks.sendTelegram }));
import { t as serviceT } from "@/lib/i18n/service-translations";
import { readQuickServiceJobStates } from "@/lib/quick-service/job-status-query";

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
    db.job.findMany.mockResolvedValue([
      { id: "job_mine", status: "FAILED", payload: { action: "install", slug: "alist" }, errorMessage: "pull access denied", createdBy: "u_1" },
      { id: "job_theirs", status: "FAILED", payload: { action: "stop", slug: "gitea", serverId: "node" }, errorMessage: "secret output", createdBy: "u_2" },
      { id: "job_run", status: "RUNNING", payload: { action: "update", slug: "ghost" }, errorMessage: null, createdBy: "u_1" },
    ]);
    db.server.findMany.mockResolvedValue([{ id: "node" }]);
    const states = await readQuickServiceJobStates(["job_mine", "job_theirs", "job_run", "bad id!", "job_mine"], {
      userId: "u_1", roles: [], currentTeamId: "team_a",
    });
    expect(states).toEqual([
      { id: "job_mine", status: "failed", action: "install", slug: "alist", error: "pull access denied" },
      { id: "job_theirs", status: "failed", action: "stop", slug: "gitea", error: null },
      { id: "job_run", status: "running", action: "update", slug: "ghost", error: null },
    ]);
    // Only well-formed ids, once each, of quick-service jobs inside the scope.
    expect(db.job.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ id: { in: ["job_mine", "job_theirs", "job_run"] }, type: "quick_service.lifecycle" },
        { AND: [{ teamId: "team_a", team: { deletedAt: null } }, { OR: expect.any(Array) }] }] },
    }));
    await expect(readQuickServiceJobStates([], { userId: "u_1", roles: ["admin"], currentTeamId: null })).resolves.toEqual([]);
  });

  it("keeps the 21st tracked job visible and masks its error under the same viewer scope", async () => {
    const ids = Array.from({ length: 21 }, (_, index) => `job_${index + 1}`);
    const scope = { AND: [{ teamId: "team_a", team: { deletedAt: null } }, { OR: expect.any(Array) }] };
    db.server.findMany.mockResolvedValue([{ id: "node" }]);
    db.job.findMany.mockImplementation(({ where }) => where.AND[0].id.in.map((id: string) => ({
      id, status: id === "job_21" ? "FAILED" : "RUNNING",
      payload: { action: "install", slug: "demo", serverId: "node" }, createdBy: "teammate", errorMessage: "private details",
    })));

    const states = await readQuickServiceJobStates([...ids, "job_1", "bad id"], {
      userId: "requester", roles: [], currentTeamId: "team_a",
    });

    expect(states.map(state => state.id)).toEqual(ids);
    expect(states[20]).toEqual({ id: "job_21", status: "failed", action: "install", slug: "demo", error: null });
    expect(db.job.findMany.mock.calls.map(([query]) => query.where)).toEqual([
      { AND: [{ id: { in: ids.slice(0, 20) }, type: "quick_service.lifecycle" }, scope] },
      { AND: [{ id: { in: ["job_21"] }, type: "quick_service.lifecycle" }, scope] },
    ]);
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
});
