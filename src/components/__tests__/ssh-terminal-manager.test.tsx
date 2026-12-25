/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useImperativeHandle, type Ref } from "react";
import { render, screen, fireEvent, within } from "@testing-library/react";

vi.mock("@/lib/i18n/use-locale", () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: "zh" as const,
  }),
}));

const panelMountLog: string[] = [];
/** Each `endSession` the manager asks of a panel, by server: closing a tab on purpose ends its shell. */
const endedSessions = vi.hoisted(() => [] as string[]);

vi.mock("@/components/ssh-terminal-panel", () => ({
  SshTerminalPanel: (props: {
    serverId: string;
    visible: boolean;
    fullscreen?: boolean;
    onToggleFullscreen?: () => void;
    onClose: () => void;
    onCloseRequest?: () => void;
    ref?: Ref<{ endSession(): void }>;
  }) => {
    // The handle the real panel gives the manager (a function component's ref is a prop).
    useImperativeHandle(props.ref, () => ({ endSession: () => { endedSessions.push(props.serverId); } }), [props.serverId]);
    // Track mounts via module-level side effect in render (strict-mode may double).
    // We care that minimize does not unmount: serverId stays present in DOM.
    return (
      <div
        data-testid={`mock-panel-${props.serverId}`}
        data-visible={props.visible ? "1" : "0"}
        data-fullscreen={props.fullscreen ? "1" : "0"}
      >
        panel-{props.serverId}
        <button type="button" onClick={props.onToggleFullscreen} data-testid={`mock-fullscreen-${props.serverId}`}>
          fullscreen
        </button>
        {/* The panel's own close button: with an owner that decides it only asks, as the real panel does. */}
        <button type="button" onClick={props.onCloseRequest ?? props.onClose} data-testid={`mock-close-${props.serverId}`}>
          close
        </button>
      </div>
    );
  },
}));

import { SshTerminalManager, type SshTerminalTab } from "../ssh-terminal-manager";

const tabs: SshTerminalTab[] = [
  {
    id: "srv1-1",
    serverId: "srv1",
    serverName: "Alpha",
    host: "1.1.1.1",
    status: "connected",
  },
];

describe("SshTerminalManager minimize keeps sessions mounted", () => {
  beforeEach(() => {
    panelMountLog.length = 0;
  });

  it("keeps SshTerminalPanel mounted after minimize and restore", () => {
    render(
      <SshTerminalManager
        tabs={tabs}
        activeTabIndex={0}
        onTabSelect={vi.fn()}
        onTabClose={vi.fn()}
        onClose={vi.fn()}
        onStatusChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId("mock-panel-srv1")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("ssh-terminal-minimize"));
    // Pill appears; panel must still be in document (connection alive)
    expect(screen.getByTestId("ssh-terminal-minimized-pill")).toBeInTheDocument();
    expect(screen.getByTestId("mock-panel-srv1")).toBeInTheDocument();
    expect(screen.getByTestId("mock-panel-srv1").getAttribute("data-visible")).toBe("0");

    fireEvent.click(screen.getByTestId("ssh-terminal-minimized-pill"));
    expect(screen.getByTestId("mock-panel-srv1")).toBeInTheDocument();
    expect(screen.getByTestId("mock-panel-srv1").getAttribute("data-visible")).toBe("1");
  });

  it("renders a mobile resize handle without unmounting the terminal", () => {
    render(
      <SshTerminalManager
        tabs={tabs}
        activeTabIndex={0}
        onTabSelect={vi.fn()}
        onTabClose={vi.fn()}
        onClose={vi.fn()}
        onStatusChange={vi.fn()}
      />,
    );

    const manager = screen.getByRole("region");
    expect(manager).toHaveAttribute("data-mobile-fullscreen", "true");
    expect(screen.getByTestId("ssh-terminal-mobile-resize-handle")).toBeInTheDocument();
    expect(screen.getByTestId("mock-panel-srv1")).toBeInTheDocument();
  });
});

describe("SshTerminalManager full screen", () => {
  const renderManager = (onTabClose = vi.fn()) => {
    render(
      <SshTerminalManager
        tabs={tabs}
        activeTabIndex={0}
        onTabSelect={vi.fn()}
        onTabClose={onTabClose}
        onClose={vi.fn()}
        onStatusChange={vi.fn()}
      />,
    );
    return { onTabClose };
  };

  let fullscreenElement: Element | null = null;
  const requestFullscreen = vi.fn(() => {
    fullscreenElement = document.documentElement;
    return Promise.resolve();
  });
  const exitFullscreen = vi.fn(() => {
    fullscreenElement = null;
    return Promise.resolve();
  });

  beforeEach(() => {
    fullscreenElement = null;
    requestFullscreen.mockClear();
    exitFullscreen.mockClear();
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreenElement });
    Object.defineProperty(document.documentElement, "requestFullscreen", { configurable: true, value: requestFullscreen });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exitFullscreen });
  });

  it("gives the active terminal the whole viewport and hides the title and tab bars", async () => {
    renderManager();
    const region = screen.getByRole("region");
    expect(screen.getByRole("tablist")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("mock-fullscreen-srv1"));

    expect(region.parentElement).toHaveAttribute("data-fullscreen", "true");
    expect(screen.getByTestId("mock-panel-srv1")).toHaveAttribute("data-fullscreen", "1");
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByTestId("ssh-terminal-minimize")).not.toBeInTheDocument();
    await vi.waitFor(() => expect(requestFullscreen).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId("mock-fullscreen-srv1"));
    expect(region.parentElement).not.toHaveAttribute("data-fullscreen");
    expect(screen.getByRole("tablist")).toBeInTheDocument();
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
  });

  it("keeps a compact session strip in full screen when several sessions are open", () => {
    // Full screen hid the tab bar with the title bar, and there was no other
    // way to switch sessions: browsers keep Ctrl+Tab for their own tabs.
    const onTabSelect = vi.fn();
    const two: SshTerminalTab[] = [...tabs, { id: "srv2-1", serverId: "srv2", serverName: "Beta", host: "2.2.2.2", status: "connected" }];
    render(
      <SshTerminalManager tabs={two} activeTabIndex={0} onTabSelect={onTabSelect} onTabClose={vi.fn()} onClose={vi.fn()} onStatusChange={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId("mock-fullscreen-srv1"));
    expect(screen.getByRole("region").parentElement).toHaveAttribute("data-fullscreen", "true");
    expect(screen.queryByTestId("ssh-terminal-minimize")).not.toBeInTheDocument();
    const strip = screen.getByTestId("ssh-terminal-fullscreen-tabs");
    expect(strip).toHaveAttribute("role", "tablist");
    fireEvent.click(within(strip).getByText("Beta"));
    expect(onTabSelect).toHaveBeenCalledWith(1);
  });

  it("stays usable where the browser has no Fullscreen API (iOS Safari)", () => {
    Object.defineProperty(document.documentElement, "requestFullscreen", { configurable: true, value: undefined });
    renderManager();

    fireEvent.click(screen.getByTestId("mock-fullscreen-srv1"));
    expect(screen.getByRole("region").parentElement).toHaveAttribute("data-fullscreen", "true");

    fireEvent.click(screen.getByTestId("mock-fullscreen-srv1"));
    expect(screen.getByRole("region").parentElement).not.toHaveAttribute("data-fullscreen");
    expect(exitFullscreen).not.toHaveBeenCalled();
  });

  it("leaves full screen when the browser leaves it on its own (Esc, back gesture)", async () => {
    renderManager();
    fireEvent.click(screen.getByTestId("mock-fullscreen-srv1"));
    await vi.waitFor(() => expect(requestFullscreen).toHaveBeenCalledTimes(1));

    fullscreenElement = null;
    fireEvent(document, new Event("fullscreenchange"));

    expect(screen.getByRole("region").parentElement).not.toHaveAttribute("data-fullscreen");
    expect(screen.getByRole("tablist")).toBeInTheDocument();
  });

  it("makes Escape leave full screen, then fold the workbench away without ending the shell", () => {
    const { onTabClose } = renderManager();
    fireEvent.click(screen.getByTestId("mock-fullscreen-srv1"));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("region").parentElement).not.toHaveAttribute("data-fullscreen");
    expect(onTabClose).not.toHaveBeenCalled();

    // A second Escape minimizes; closing a tab (which ends its shell) is an explicit click.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onTabClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("ssh-terminal-minimized-pill")).toBeInTheDocument();
  });

  it("leaves the workbench alone when Escape was meant for a dialog", () => {
    // Cancelling "delete this file" or "close all tabs" with Escape used to end the shell behind the dialog.
    const { onTabClose } = renderManager();
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    try {
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onTabClose).not.toHaveBeenCalled();
      expect(screen.queryByTestId("ssh-terminal-minimized-pill")).not.toBeInTheDocument();

      // A key the dialog already handled is left alone too, whatever the DOM looks like.
      dialog.remove();
      const handled = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      handled.preventDefault();
      window.dispatchEvent(handled);
      expect(onTabClose).not.toHaveBeenCalled();
      expect(screen.queryByTestId("ssh-terminal-minimized-pill")).not.toBeInTheDocument();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(onTabClose).not.toHaveBeenCalled();
      expect(screen.getByTestId("ssh-terminal-minimized-pill")).toBeInTheDocument();
    } finally {
      dialog.remove();
    }
  });

  it("keeps the minimized pill in its corner while full screen is on", () => {
    renderManager();
    fireEvent.click(screen.getByTestId("mock-fullscreen-srv1"));
    fireEvent.keyDown(window, { key: "m", ctrlKey: true });

    expect(screen.getByTestId("ssh-terminal-minimized-pill")).toBeInTheDocument();
    expect(screen.getByTestId("ssh-terminal-minimized-pill").parentElement).not.toHaveAttribute("data-fullscreen");

    fireEvent.click(screen.getByTestId("ssh-terminal-minimized-pill"));
    expect(screen.getByRole("region").parentElement).toHaveAttribute("data-fullscreen", "true");
  });
});

describe("SshTerminalManager shortcuts", () => {
  it("leaves Ctrl+Tab to a remote desktop that has the focus", () => {
    // A Windows desktop with the focus gets every key; the workbench used to switch tabs on Ctrl+Tab regardless.
    const onTabSelect = vi.fn();
    render(
      <SshTerminalManager
        tabs={[tabs[0]!, { ...tabs[0]!, id: "srv1-2", serverName: "Beta" }]}
        activeTabIndex={0}
        onTabSelect={onTabSelect}
        onTabClose={vi.fn()}
        onClose={vi.fn()}
        onStatusChange={vi.fn()}
      />,
    );
    const desktop = document.createElement("div");
    desktop.setAttribute("data-rdp-panel", "");
    document.body.appendChild(desktop);
    try {
      fireEvent.keyDown(desktop, { key: "Tab", ctrlKey: true });
      expect(onTabSelect).not.toHaveBeenCalled();
      fireEvent.keyDown(document.body, { key: "Tab", ctrlKey: true });
      expect(onTabSelect).toHaveBeenCalledWith(1);
    } finally {
      desktop.remove();
    }
  });
});

describe("SshTerminalManager follows the provider's open requests (S2-P1-5)", () => {
  const props = { tabs, activeTabIndex: 0, onTabSelect: vi.fn(), onTabClose: vi.fn(), onClose: vi.fn(), onStatusChange: vi.fn() };

  it("shows what the provider says and reports the buttons instead of keeping its own flag", () => {
    const onMinimizedChange = vi.fn();
    const view = render(<SshTerminalManager {...props} minimized onMinimizedChange={onMinimizedChange} />);
    // Folded by the provider: the pill is shown, the terminal stays mounted.
    expect(screen.getByTestId("ssh-terminal-minimized-pill")).toBeInTheDocument();
    expect(screen.getByTestId("mock-panel-srv1").getAttribute("data-visible")).toBe("0");
    fireEvent.click(screen.getByTestId("ssh-terminal-minimized-pill"));
    expect(onMinimizedChange).toHaveBeenLastCalledWith(false);
    // Nothing changes until the provider does: an open request is what unfolds it.
    expect(screen.getByTestId("ssh-terminal-minimized-pill")).toBeInTheDocument();

    view.rerender(<SshTerminalManager {...props} minimized={false} onMinimizedChange={onMinimizedChange} openSeq={1} />);
    expect(screen.queryByTestId("ssh-terminal-minimized-pill")).not.toBeInTheDocument();
    expect(screen.getByTestId("mock-panel-srv1").getAttribute("data-visible")).toBe("1");
    fireEvent.click(screen.getByTestId("ssh-terminal-minimize"));
    expect(onMinimizedChange).toHaveBeenLastCalledWith(true);
  });

  it("moves the keyboard focus to the requested tab on every open request", () => {
    vi.useFakeTimers();
    try {
      const view = render(<SshTerminalManager {...props} minimized={false} onMinimizedChange={vi.fn()} openSeq={1} />);
      vi.runAllTimers();
      const tab = screen.getAllByRole("tab").find((node) => node.getAttribute("aria-selected") === "true")!;
      expect(document.activeElement).toBe(tab);
      tab.blur();
      // The same tab requested again: the count changed, so the focus comes back.
      view.rerender(<SshTerminalManager {...props} minimized={false} onMinimizedChange={vi.fn()} openSeq={2} />);
      vi.runAllTimers();
      expect(document.activeElement).toBe(tab);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SshTerminalManager asks before the panel's own close button ends a live shell", () => {
  const manager = (status: SshTerminalTab["status"], onTabClose = vi.fn()) => {
    const view = render(
      <SshTerminalManager
        tabs={[{ id: "srv1-1", serverId: "srv1", serverName: "Alpha", host: "1.1.1.1", status }]}
        activeTabIndex={0} onTabSelect={vi.fn()} onTabClose={onTabClose} onClose={vi.fn()} onStatusChange={vi.fn()}
      />,
    );
    return { ...view, onTabClose };
  };
  beforeEach(() => { endedSessions.length = 0; });

  it("opens the confirmation and ends nothing until it is confirmed", () => {
    const { onTabClose } = manager("connected");
    fireEvent.click(screen.getByTestId("mock-close-srv1"));
    // The shell is still there: nothing was ended and the tab stays.
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("sshTerminalManager.closeConnectedDescription")).toBeInTheDocument();
    expect(endedSessions).toEqual([]);
    expect(onTabClose).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "sshTerminalManager.closeConnectedConfirm" }));
    expect(endedSessions).toEqual(["srv1"]);
    expect(onTabClose).toHaveBeenCalledTimes(1);
    expect(onTabClose).toHaveBeenCalledWith(0);
  });

  it("keeps the shell when the confirmation is cancelled", () => {
    const { onTabClose } = manager("connected");
    fireEvent.click(screen.getByTestId("mock-close-srv1"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "common.cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(endedSessions).toEqual([]);
    expect(onTabClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("mock-panel-srv1")).toBeInTheDocument();
  });

  it.each(["connecting", "error", "closed"] as const)("closes a %s tab at once: no live shell is lost", (status) => {
    const { onTabClose } = manager(status);
    fireEvent.click(screen.getByTestId("mock-close-srv1"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // The session is still ended on purpose (a kept shell must not linger), exactly once.
    expect(endedSessions).toEqual(["srv1"]);
    expect(onTabClose).toHaveBeenCalledWith(0);
  });
});
