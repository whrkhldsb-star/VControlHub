/**
 * Opening a terminal or a remote desktop while the workbench is folded to its pill did nothing
 * visible: the "minimized" flag lived inside the manager, which an open request never reached.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ssh-terminal-manager", () => ({
  SshTerminalManager: (props: {
    tabs: Array<{ id: string; serverId: string; kind?: string }>;
    activeTabIndex: number;
    minimized?: boolean;
    openSeq?: number;
    onMinimizedChange?: (minimized: boolean) => void;
    onTabClose: (index: number) => void;
  }) => (
    <div
      data-testid="workbench"
      data-minimized={String(props.minimized)}
      data-open-seq={props.openSeq}
      data-active={props.tabs[props.activeTabIndex]?.serverId}
      data-tabs={props.tabs.map((tab) => `${tab.kind}:${tab.serverId}`).join(",")}
    >
      <button type="button" onClick={() => props.onMinimizedChange?.(true)}>minimize</button>
      <button type="button" onClick={() => props.onTabClose(0)}>close-first</button>
    </div>
  ),
}));

import { INITIAL_TERMINAL_STATE, SshTerminalProvider, terminalReducer, useSshTerminal } from "@/components/ssh-terminal-context";

const alpha = { serverId: "srv_a", serverName: "Alpha", host: "10.0.0.1:22" };
const beta = { serverId: "srv_b", serverName: "Beta", host: "10.0.0.2:22" };

function Opener() {
  const { openTerminal, openRemoteDesktop } = useSshTerminal();
  return (
    <>
      <button type="button" onClick={() => openTerminal(alpha)}>open-alpha</button>
      <button type="button" onClick={() => openTerminal(beta)}>open-beta</button>
      <button type="button" onClick={() => openRemoteDesktop(beta)}>desktop-beta</button>
    </>
  );
}

const workbench = () => screen.getByTestId("workbench");
const click = (name: string) => act(() => { fireEvent.click(screen.getByRole("button", { name })); });

// The workbench is fetched when it is first opened. Fetched here, it stands at once in every test, whichever comes first.
beforeAll(async () => {
  render(<SshTerminalProvider><Opener /></SshTerminalProvider>);
  click("open-alpha");
  await screen.findByTestId("workbench");
  cleanup();
});

describe("terminalReducer", () => {
  const open = (server: typeof alpha, kind: "ssh" | "rdp" = "ssh") => ({ type: "open" as const, kind, server });

  it("unfolds the workbench on every open request, also for the tab that is already active", () => {
    let state = terminalReducer(INITIAL_TERMINAL_STATE, open(alpha));
    expect(state).toMatchObject({ minimized: false, openSeq: 1, activeTabIndex: 0 });
    state = terminalReducer(state, { type: "minimize", minimized: true });
    expect(state.minimized).toBe(true);
    // The same server again: it used to return the very same state, so nothing re-rendered.
    const again = terminalReducer(state, open(alpha));
    expect(again).not.toBe(state);
    expect(again).toMatchObject({ minimized: false, openSeq: 2, activeTabIndex: 0 });
    expect(again.tabs).toHaveLength(1);
  });

  it("switches to an existing tab and counts the request", () => {
    let state = terminalReducer(terminalReducer(INITIAL_TERMINAL_STATE, open(alpha)), open(beta));
    expect(state).toMatchObject({ activeTabIndex: 1, openSeq: 2 });
    state = terminalReducer({ ...state, minimized: true }, open(alpha));
    expect(state).toMatchObject({ activeTabIndex: 0, minimized: false, openSeq: 3 });
    expect(state.tabs).toHaveLength(2);
  });

  it("keeps the folded state through selections, status changes and closing one of several tabs", () => {
    let state = terminalReducer(terminalReducer(INITIAL_TERMINAL_STATE, open(alpha)), open(beta));
    state = terminalReducer(state, { type: "minimize", minimized: true });
    expect(terminalReducer(state, { type: "select", index: 0 }).minimized).toBe(true);
    expect(terminalReducer(state, { type: "status", tabId: state.tabs[0]!.id, status: "connected" }).minimized).toBe(true);
    expect(terminalReducer(state, { type: "close", index: 0 })).toMatchObject({ minimized: true, openSeq: 2 });
    // The last tab gone: the next workbench starts unfolded.
    expect(terminalReducer(terminalReducer(state, { type: "close", index: 0 }), { type: "close", index: 0 })).toMatchObject({ tabs: [], minimized: false });
    expect(terminalReducer(state, { type: "closeAll" })).toMatchObject({ tabs: [], minimized: false });
  });
});

describe("SshTerminalProvider", () => {
  it("brings a folded workbench back when a terminal or a remote desktop is opened", async () => {
    render(<SshTerminalProvider><Opener /></SshTerminalProvider>);
    click("open-alpha");
    expect(await screen.findByTestId("workbench")).toHaveAttribute("data-minimized", "false");
    expect(workbench()).toHaveAttribute("data-open-seq", "1");

    click("minimize");
    expect(workbench()).toHaveAttribute("data-minimized", "true");
    // The server whose tab is already active: this click used to do nothing at all.
    click("open-alpha");
    expect(workbench()).toHaveAttribute("data-minimized", "false");
    expect(workbench()).toHaveAttribute("data-open-seq", "2");

    click("minimize");
    click("open-beta");
    expect(workbench()).toHaveAttribute("data-minimized", "false");
    expect(workbench()).toHaveAttribute("data-active", "srv_b");

    click("minimize");
    click("desktop-beta");
    expect(workbench()).toHaveAttribute("data-minimized", "false");
    expect(workbench()).toHaveAttribute("data-tabs", "ssh:srv_a,ssh:srv_b,rdp:srv_b");
    expect(workbench()).toHaveAttribute("data-open-seq", "4");
  });
});

describe("SshTerminalProvider after a reload", () => {
  const key = 'vch-terminal-tabs:["user-1","team-1"]';
  function remember(savedAt: number, tabs = [{ id: "srv_a-1", serverId: "srv_a", serverName: "Alpha", host: "10.0.0.1:22" }]) {
    window.sessionStorage.setItem(key, JSON.stringify({ savedAt, tabs }));
  }
  function signIn() {
    document.documentElement.dataset.preferencesUser = "user-1";
    document.documentElement.dataset.preferencesTeam = "team-1";
  }
  function signOut() {
    delete document.documentElement.dataset.preferencesUser;
    delete document.documentElement.dataset.preferencesTeam;
    window.sessionStorage.clear();
    window.localStorage.clear();
  }

  it("[F-05] brings the sessions back as a pill that takes them up again when opened", () => {
    signIn();
    try {
      remember(Date.now() - 60_000);
      render(<SshTerminalProvider><Opener /></SshTerminalProvider>);
      const pill = screen.getByTestId("ssh-terminal-minimized-pill");
      expect(pill).toHaveTextContent("sshTerminalManager.resumeCount");
      // The shells are not taken up behind the user's back: no workbench (and no connection) until opened.
      expect(screen.queryByTestId("workbench")).toBeNull();
      // A second reload before the pill is opened still finds them.
      expect(window.sessionStorage.getItem(key)).toContain("srv_a");
      act(() => { fireEvent.click(pill); });
      expect(workbench()).toHaveAttribute("data-tabs", "ssh:srv_a");
      expect(workbench()).toHaveAttribute("data-minimized", "false");
    } finally {
      signOut();
    }
  });

  it("[F-05] offers nothing once the gateway no longer keeps the shells, and lets the pill go when that time comes", () => {
    signIn();
    vi.useFakeTimers();
    try {
      remember(Date.now() - 11 * 60_000);
      const { unmount } = render(<SshTerminalProvider><Opener /></SshTerminalProvider>);
      expect(screen.queryByTestId("ssh-terminal-minimized-pill")).toBeNull();
      expect(window.sessionStorage.getItem(key)).toBeNull();
      unmount();

      remember(Date.now() - 9 * 60_000);
      render(<SshTerminalProvider><Opener /></SshTerminalProvider>);
      expect(screen.getByTestId("ssh-terminal-minimized-pill")).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(61_000); });
      expect(screen.queryByTestId("ssh-terminal-minimized-pill")).toBeNull();
      expect(window.sessionStorage.getItem(key)).toBeNull();
    } finally {
      vi.useRealTimers();
      signOut();
    }
  });

  it("[F-05] remembers the open terminals for this account and customer, and only while the shells are kept", () => {
    signIn();
    try {
      render(<SshTerminalProvider><Opener /></SshTerminalProvider>);
      click("open-alpha");
      click("desktop-beta");
      const stored = JSON.parse(window.sessionStorage.getItem(key)!);
      expect(stored.tabs).toEqual([expect.objectContaining({ serverId: "srv_a", serverName: "Alpha", host: "10.0.0.1:22" })]);
      click("close-first");
      expect(window.sessionStorage.getItem(key)).toBeNull();
    } finally {
      signOut();
    }
  });

  it("[F-05] does not offer the sessions again when the shells end with the page", () => {
    signIn();
    window.localStorage.setItem("ssh-terminal-keep-alive", "0");
    try {
      remember(Date.now() - 60_000);
      render(<SshTerminalProvider><Opener /></SshTerminalProvider>);
      expect(screen.queryByTestId("ssh-terminal-minimized-pill")).toBeNull();
    } finally {
      signOut();
    }
  });
});
