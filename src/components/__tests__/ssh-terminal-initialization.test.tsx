import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { sshTerminalResumeStore } from "../ssh-terminal-keep-alive";
import { SshTerminalPanel } from "../ssh-terminal-panel";
import * as runtime from "../ssh-terminal-runtime";

const terminal = vi.hoisted(() => ({
  fit: vi.fn(),
  open: vi.fn(),
  dispose: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    textarea = document.createElement("textarea");
    options = {};
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    onData() {}
    open(host: HTMLElement) {
      host.append(this.textarea);
      terminal.open();
    }
    dispose = terminal.dispose;
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = terminal.fit; } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("../ssh-terminal-connection", () => ({
  createSshTerminalConnection: () => ({
    start: terminal.connect,
    dispose: terminal.disconnect,
    resize: vi.fn(),
  }),
}));

const props = {
  serverId: "srv_1",
  serverName: "prod-vps",
  host: "203.0.113.10:22",
  visible: true,
  operatingSystem: "LINUX",
  tabId: "tab_1",
  resumeForTab: () => sshTerminalResumeStore("srv_1"),
  onCloseRequest: vi.fn(),
} as const;

describe("SSH terminal initialization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("releases an opened terminal when fitting fails and connects once after manual retry", async () => {
    terminal.fit.mockImplementationOnce(() => { throw new Error("fit failed"); });
    const view = render(<SshTerminalPanel {...props} />);
    const host = screen.getByTestId("ssh-terminal-surface");
    const removed = vi.spyOn(host, "removeEventListener");
    const retry = await screen.findByRole("button", { name: "重连" });
    expect(screen.getByRole("status")).toHaveTextContent("连接失败");
    expect(screen.getByText(/终端加载失败/)).toBeInTheDocument();
    expect(removed).toHaveBeenCalledWith("input", expect.any(Function), true);
    expect(host).toBeEmptyDOMElement();
    expect(terminal.dispose).toHaveBeenCalledTimes(1);
    expect(terminal.connect).not.toHaveBeenCalled();

    fireEvent.click(retry);
    expect(screen.getByRole("status")).toHaveTextContent("连接中");
    await waitFor(() => expect(terminal.connect).toHaveBeenCalledTimes(1));
    expect(terminal.open).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll("textarea")).toHaveLength(1);
    expect(screen.queryByText(/终端加载失败/)).not.toBeInTheDocument();
    view.unmount();
    expect(terminal.dispose).toHaveBeenCalledTimes(2);
    expect(terminal.disconnect).toHaveBeenCalledTimes(1);
  });

  it("can load a missing addon again before a connection exists", async () => {
    vi.spyOn(runtime, "loadTerminalRuntime").mockRejectedValueOnce(new Error("unavailable chunk"));
    render(<SshTerminalPanel {...props} />);
    const retry = await screen.findByRole("button", { name: "重连" });
    expect(terminal.open).not.toHaveBeenCalled();
    expect(terminal.connect).not.toHaveBeenCalled();

    fireEvent.click(retry);
    await waitFor(() => expect(terminal.connect).toHaveBeenCalledTimes(1));
    expect(terminal.open).toHaveBeenCalledTimes(1);
  });

  it.each(["resolve", "reject"])("ignores an addon that finishes after unmount (%s)", async (outcome) => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof runtime.loadTerminalRuntime>>>();
    const load = vi.spyOn(runtime, "loadTerminalRuntime").mockReturnValueOnce(pending.promise);
    const onStatusChange = vi.fn();
    const view = render(<SshTerminalPanel {...props} onStatusChange={onStatusChange} />);
    expect(load).toHaveBeenCalledOnce();
    view.unmount();
    onStatusChange.mockClear();
    await act(async () => {
      if (outcome === "resolve") pending.resolve(await runtime.loadTerminalRuntime());
      else pending.reject(new Error("unavailable chunk"));
    });
    expect(onStatusChange).not.toHaveBeenCalled();
    expect(terminal.open).not.toHaveBeenCalled();
    expect(terminal.connect).not.toHaveBeenCalled();
  });
});
