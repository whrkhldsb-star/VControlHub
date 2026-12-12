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
import { fireEvent, screen } from "@testing-library/react";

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
  post: vi.fn(), patch: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(async () => undefined),
  dockerStatus: vi.fn(),
}));
vi.mock("@/lib/http/api-client", () => ({ api: { post: mocks.post, patch: mocks.patch } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));

import { renderHookWithI18n, renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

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
  it("keeps the card busy until the worker finishes, then says how it ended (with the reason and the task)", async () => {
    vi.useFakeTimers();
    const { useQuickServiceActions } = await import("@/app/quick-services/use-quick-service-actions");
    const fetchCatalog = vi.fn(async () => undefined);
    const states: Array<{ id: string; status: string; action: string; slug: string; error: string | null }> = [];
    const fetchJobStates = vi.fn(async () => states.map((state) => ({ ...state })) as never);
    mocks.post.mockResolvedValue({ success: true, queued: true, jobId: "j1", taskId: "job:j1", status: "PENDING" });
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
    mocks.patch.mockResolvedValue({ success: true, queued: true, jobId: "j2", taskId: "job:j2" });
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
