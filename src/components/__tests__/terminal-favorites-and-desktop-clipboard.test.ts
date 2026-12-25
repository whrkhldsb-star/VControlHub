import { createElement as h } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The favorites panel works before an SSH connection, and does not need a terminal emulator or a network peer.
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  options = {}; textarea = document.createElement("textarea");
  loadAddon() {} open(parent: HTMLElement) { parent.append(this.textarea); }
  attachCustomKeyEventHandler() {} onData() {} dispose() {} focus() {}
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@/components/ssh-terminal-connection", () => ({ createSshTerminalConnection: () => ({ start() {}, dispose() {}, resize() {} }) }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("AW5 · browser state", () => {
  it("S5B-P2-5 · SSH favorites follow the account and selected customer, ignoring origin-wide history", async () => {
    const { SshTerminalPanel } = await import("@/components/ssh-terminal-panel");
    const identity = document.documentElement.dataset;
    const panel = () => h(SshTerminalPanel, { serverId: "test", serverName: "fixture", host: "example.invalid", visible: true,
      operatingSystem: "LINUX", tabId: "tab", resumeForTab: () => ({ load: () => null, save() {}, clear() {} }) as never, onCloseRequest: vi.fn() });
    localStorage.setItem("ssh-favorite-commands", JSON.stringify(["legacy command"]));
    identity.preferencesUser = "alpha"; identity.preferencesTeam = "customer";
    try {
      const view = render(panel());
      fireEvent.click(screen.getByRole("button", { name: "sshTerminalModal.panelToggle" }));
      expect(screen.queryByText("legacy command")).toBeNull();
      fireEvent.change(screen.getByLabelText("sshTerminalModal.favoritesLabel"), { target: { value: "alpha favorite" } });
      fireEvent.click(screen.getByRole("button", { name: "sshTerminalModal.favoritesAdd" }));
      expect(await screen.findByText("alpha favorite")).toBeVisible();
      for (const [userId, teamId] of [["beta", "customer"], ["alpha", "other"], ["alpha", ""]]) {
        identity.preferencesUser = userId; identity.preferencesTeam = teamId; view.rerender(panel());
        expect(screen.queryByText("alpha favorite")).toBeNull();
      }
      identity.preferencesUser = "alpha"; identity.preferencesTeam = "customer"; view.rerender(panel());
      expect(screen.getByText("alpha favorite")).toBeVisible();
    } finally { delete identity.preferencesUser; delete identity.preferencesTeam; localStorage.clear(); }
  });

  it("S5B-P2-8 · hiding then restoring a desktop invalidates a pending clipboard stream", async () => {
    const { RemoteDesktopPanel } = await import("@/components/remote-desktop-panel");
    const { instruction } = await import("@/lib/rdp/protocol");
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1; readyState = 1; send = vi.fn(); close = vi.fn();
      onopen?: () => void; onmessage?: (e: { data: string }) => void;
      constructor() { sockets.push(this); }
    }
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(new Proxy({}, { get: () => vi.fn() }) as CanvasRenderingContext2D);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ token: "fixture", path: "/rdp" })));
    const panel = (visible: boolean) => h(RemoteDesktopPanel, { visible, serverId: "fixture", serverName: "win", host: "example.invalid", onClose: vi.fn() });
    const view = render(panel(true));
    await waitFor(() => expect(sockets[0]?.onmessage).toBeTypeOf("function"));
    const socket = sockets[0]!;
    const send = (data: string) => act(() => socket.onmessage?.({ data }));
    act(() => socket.onopen?.()); send(instruction("", "uuid") + instruction("sync", "1"));
    const begin = (id: string) => send(instruction("clipboard", id, "text/plain") + instruction("blob", id, btoa("fixture")));
    begin("1"); view.rerender(panel(false)); view.rerender(panel(true)); send(instruction("end", "1"));
    begin("2"); fireEvent(window, new Event("blur")); send(instruction("end", "2"));
    expect(writeText).not.toHaveBeenCalled();
    begin("3"); send(instruction("end", "3"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("fixture");
  });
});
