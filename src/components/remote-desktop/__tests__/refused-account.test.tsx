import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WindowsAccountState } from "@/lib/rdp/windows-account-types";
import { RefusedAccount } from "../refused-account";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/http/api-client", async (original) => ({ ...await original<object>(), api: http }));
vi.mock("@/lib/i18n/use-locale", () => {
  const t = (key: string, values: Record<string, unknown> = {}) => [key, ...Object.values(values)].join(" ");
  return { useI18n: () => ({ t }) };
});

const account = (state: Partial<WindowsAccountState> = {}): WindowsAccountState => ({ account: "ops", state: "locked", unlocksInSeconds: 200, failures: [], canUnlock: true, ...state });
const after = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const connect = vi.fn();
async function show(count = 1, since = Date.now()) {
  render(<RefusedAccount serverId="win 1" refusal={{ since, count }} onConnect={connect} />);
  await after(0);
}

describe("an account Windows refuses", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("is shown as locked, until when and because of whom, and connected again once the lock is over", async () => {
    http.get.mockResolvedValue(account({ failures: [{ from: "msedge.exe", local: true, count: 10 }, { from: "198.51.100.7", local: false, count: 2 }] }));
    await show();
    expect(http.get).toHaveBeenCalledWith("/api/servers/win%201/windows-account", expect.anything());
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.locked ops");
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.unlocksIn 03:20");
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.failure.program msedge.exe 10");
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.failure.address 198.51.100.7 2");
    await after(200_000);
    expect(connect).not.toHaveBeenCalled();
    await after(3_000);
    expect(connect).toHaveBeenCalled();
  });

  it("is not tried every few seconds when the server says a lock is over and Windows says it is not", async () => {
    http.get.mockResolvedValue(account({ unlocksInSeconds: 0 }));
    await show(2);
    await after(14_000);
    expect(connect).not.toHaveBeenCalled();
    await after(2_000);
    expect(connect).toHaveBeenCalled();
  });

  it("is unlocked and connected with one press", async () => {
    http.get.mockResolvedValueOnce(account()).mockResolvedValueOnce(account({ unlocksInSeconds: 190 })).mockResolvedValue(account({ state: "usable", unlocksInSeconds: null }));
    http.post.mockResolvedValue({ commandId: "c1", waitsForApproval: false });
    await show(3);
    fireEvent.click(screen.getByRole("button", { name: "rdp.account.unlock" }));
    await after(0);
    expect(http.post).toHaveBeenCalledWith("/api/servers/win%201/windows-account", {});
    expect(screen.getByRole("button", { name: "rdp.account.unlocking" })).toBeInTheDocument();
    await after(3_000);
    expect(connect).not.toHaveBeenCalled();
    await after(4_000);
    expect(connect).toHaveBeenCalled();
  });

  it("says when lifting the lock waits for somebody's approval, and where", async () => {
    http.get.mockResolvedValue(account());
    http.post.mockResolvedValue({ commandId: "c1", waitsForApproval: true });
    await show();
    fireEvent.click(screen.getByRole("button", { name: "rdp.account.unlock" }));
    await after(0);
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.unlockWaits");
    expect(screen.getByRole("link", { name: "rdp.account.viewCommand" })).toHaveAttribute("href", expect.stringContaining("c1"));
  });

  it("connects when the approval comes after minutes, and stops promising it after half an hour", async () => {
    http.get.mockResolvedValue(account({ unlocksInSeconds: null }));
    http.post.mockResolvedValue({ commandId: "c1", waitsForApproval: true });
    await show();
    fireEvent.click(screen.getByRole("button", { name: "rdp.account.unlock" }));
    await after(0);
    await after(8 * 60_000);
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.unlockWaits");
    expect(connect).not.toHaveBeenCalled();
    http.get.mockResolvedValue(account({ state: "usable", unlocksInSeconds: null }));
    await after(16_000);
    expect(connect).toHaveBeenCalled();
    cleanup(); connect.mockClear();
    http.get.mockResolvedValue(account({ unlocksInSeconds: null }));
    await show();
    fireEvent.click(screen.getByRole("button", { name: "rdp.account.unlock" }));
    await after(0);
    await after(31 * 60_000);
    expect(screen.getByRole("alert")).not.toHaveTextContent("rdp.account.unlockWaits");
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.unlockSlow");
    expect(screen.getByRole("link", { name: "rdp.account.viewCommand" })).toBeInTheDocument();
  });

  it("points to the command when the account stays locked after it", async () => {
    http.get.mockResolvedValue(account({ unlocksInSeconds: null }));
    http.post.mockResolvedValue({ commandId: "c1", waitsForApproval: false });
    await show();
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.unlocksByHand");
    fireEvent.click(screen.getByRole("button", { name: "rdp.account.unlock" }));
    await after(0);
    await after(40_000);
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.unlockSlow");
    expect(screen.getByRole("link", { name: "rdp.account.viewCommand" })).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
    // The account is not looked at for ever.
    const reads = http.get.mock.calls.length;
    await after(60_000);
    expect(http.get.mock.calls).toHaveLength(reads);
  });

  it("says why the command was refused, and may be pressed again", async () => {
    http.get.mockResolvedValue(account());
    http.post.mockRejectedValue(new Error("not allowed"));
    await show();
    fireEvent.click(screen.getByRole("button", { name: "rdp.account.unlock" }));
    await after(0);
    expect(screen.getByRole("alert")).toHaveTextContent("not allowed");
    expect(screen.getByRole("button", { name: "rdp.account.unlock" })).toBeEnabled();
  });

  it("offers no unlocking to somebody who may not file commands", async () => {
    http.get.mockResolvedValue(account({ canUnlock: false }));
    await show();
    expect(screen.queryByRole("button", { name: "rdp.account.unlock" })).toBeNull();
  });

  it("is tried once when the lock has just ended, and not again when Windows refuses it all the same", async () => {
    http.get.mockResolvedValue(account({ state: "usable", unlocksInSeconds: null }));
    await show();
    await after(1_000);
    expect(connect).toHaveBeenCalled();
    cleanup(); connect.mockClear();
    await show(2);
    await after(120_000);
    expect(connect).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.usable ops");
  });

  it.each(["disabled", "expired", "passwordExpired"] as const)("waits for a person when it is %s", async (state) => {
    http.get.mockResolvedValue(account({ state, unlocksInSeconds: null }));
    await show();
    await after(10 * 60_000);
    expect(screen.getByRole("alert")).toHaveTextContent(`rdp.account.${state} ops`);
    expect(connect).not.toHaveBeenCalled();
  });

  it("is tried every minute for half an hour where no Agent can say more", async () => {
    http.get.mockRejectedValue(new Error("no Agent"));
    await show();
    expect(screen.getByRole("alert")).toHaveTextContent("no Agent");
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.retrying");
    await after(59_000);
    expect(connect).not.toHaveBeenCalled();
    await after(2_000);
    expect(connect).toHaveBeenCalled();
    cleanup(); connect.mockClear();
    await show(30, Date.now() - 31 * 60_000);
    await after(5 * 60_000);
    expect(screen.getByRole("alert")).toHaveTextContent("rdp.account.retryOver");
    expect(connect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "rdp.account.connectNow" }));
    expect(connect).toHaveBeenCalled();
  });
});
