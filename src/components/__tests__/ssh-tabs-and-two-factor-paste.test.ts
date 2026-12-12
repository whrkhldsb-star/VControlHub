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
  post: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(async () => undefined),
  dockerStatus: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: mocks.post } }));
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

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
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

/* ── UX polish ──────────────────────────────────────────────────── */

describe("Shard 2 polish", () => {
  it("takes a pasted 2FA code with spaces", async () => {
    const { normalizeSetupCode } = await import("@/components/two-factor-settings");
    expect(normalizeSetupCode("123 456")).toBe("123456");
    expect(normalizeSetupCode(" 123-456 ")).toBe("123456");
    expect(normalizeSetupCode("1234567")).toBe("123456");
  });
});
