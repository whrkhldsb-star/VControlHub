import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, createRef } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), post: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: mocks.post } }));
// The terminal itself is xterm in a browser: the panel's close button is what is under test.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    buffer = { active: { type: "normal", cursorY: 0, viewportY: 0, length: 1, getLine: () => ({ translateToString: () => "" }) } };
    modes = { mouseTrackingMode: "none" };
    options: Record<string, unknown> = {};
    textarea = document.createElement("textarea");
    loadAddon() {}
    open(parent: HTMLElement) { parent.appendChild(this.textarea); }
    input() {}
    attachCustomKeyEventHandler() {}
    hasSelection() { return false; }
    getSelection() { return ""; }
    clearSelection() {}
    scrollLines() {}
    write() {}
    focus() {}
    onData() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class { findNext() {} findPrevious() {} clearDecorations() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { browserT } from "@/lib/i18n/browser-translations";
import type { SshTerminalPanelHandle } from "@/components/ssh-terminal-panel";

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/* ── SSH panel close button ─────────────────────────────────────── */

describe("follow-up · the SSH panel's close button asks its owner before a shell ends", () => {
  class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances: FakeSocket[] = [];
    readyState = 0;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeSocket.instances.push(this); }
    send(data: string) { this.sent.push(data); }
    close() {}
  }
  const END = JSON.stringify({ type: "end" });
  const RESUME_KEY = "ssh-terminal-resume:srv_close";

  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    mocks.post.mockResolvedValue({ token: "handshake-token" });
    window.sessionStorage.removeItem(RESUME_KEY);
  });
  afterEach(() => { window.sessionStorage.removeItem(RESUME_KEY); });

  async function connectedPanel(props: { onClose: () => void; onCloseRequest?: () => void }) {
    const { SshTerminalPanel } = await import("@/components/ssh-terminal-panel");
    const ref = createRef<SshTerminalPanelHandle>();
    renderWithI18n(createElement(SshTerminalPanel, { ref, serverId: "srv_close", serverName: "web", host: "203.0.113.10:22", visible: true, ...props }), { locale: "zh" });
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const socket = FakeSocket.instances[0]!;
    act(() => {
      socket.readyState = FakeSocket.OPEN;
      socket.onopen?.();
      socket.onmessage?.({ data: JSON.stringify({ type: "connected" }) });
      socket.onmessage?.({ data: JSON.stringify({ type: "session", resumeId: "c".repeat(32), resumed: false, keepAliveMs: 600_000 }) });
    });
    expect(window.sessionStorage.getItem(RESUME_KEY)).toBe("c".repeat(32));
    return { socket, ref };
  }

  it("only asks when an owner decides the close, and ends the shell once the owner says so", async () => {
    const onClose = vi.fn();
    const onCloseRequest = vi.fn();
    const { socket, ref } = await connectedPanel({ onClose, onCloseRequest });
    fireEvent.click(screen.getByRole("button", { name: browserT("sshTerminalModal.ariaClose", "zh") }));
    // The shell lives on while the owner asks the user: nothing was sent, nothing forgotten.
    expect(onCloseRequest).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(socket.sent).not.toContain(END);
    expect(window.sessionStorage.getItem(RESUME_KEY)).toBe("c".repeat(32));
    // Confirmed: the owner ends it through the handle.
    act(() => { ref.current!.endSession(); });
    expect(socket.sent.filter((data) => data === END)).toHaveLength(1);
    expect(window.sessionStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("ends the shell itself where nobody else decides", async () => {
    const onClose = vi.fn();
    const { socket } = await connectedPanel({ onClose });
    fireEvent.click(screen.getByRole("button", { name: browserT("sshTerminalModal.ariaClose", "zh") }));
    expect(socket.sent).toContain(END);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
