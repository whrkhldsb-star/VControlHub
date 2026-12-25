// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodePowerShellProgram, LONGEST_ENCODED_PROGRAM, readTemplateCommand } from "@/lib/command/template-command";
import type { SessionPayload } from "@/lib/auth/session";

const mocks = vi.hoisted(() => ({ server: vi.fn(), run: vi.fn(), submit: vi.fn(), scope: vi.fn(() => ({ teamId: "t" })) }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findFirst: mocks.server } } }));
vi.mock("@/lib/auth/team-scope", () => ({ serverTeamWhere: mocks.scope }));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: mocks.run }));
vi.mock("@/lib/command/person-submission", () => ({ submitPersonCommand: mocks.submit }));

import { readWindowsAccount, unlockWindowsAccount } from "../windows-account";
import { localWindowsAccount, parseWindowsAccount, windowsAccountScript } from "../windows-account-program";

const session = (...permissions: string[]) => ({ userId: "u", username: "ops", roles: [], permissions, currentTeamId: "t" }) as unknown as SessionPayload;
const windows = { id: "w", name: "win", username: "ops", rdpDomain: null, teamId: "t", managementMode: "AGENT", operatingSystem: "WINDOWS" };
// What a Windows Server 2025 printed for an account locked three seconds before.
const LOCKED = `{"Locked":true,"Disabled":false,"Expired":false,"PasswordExpired":false,"LockSeconds":600,"LockedFor":3,"From":[{"Source":"program|msedge.exe","Count":10},{"Source":"address|198.51.100.7","Count":2}]}`;
const answered = (stdout: string, exitCode = 0) => mocks.run.mockResolvedValue({ ok: true, transport: "agent", result: { stdout, stderr: "", exitCode } });

describe("the account a remote desktop signs in with", () => {
  it("is asked about only when it is the server's own and its name is harmless in a program", () => {
    expect(localWindowsAccount("ops", null)).toBe("ops");
    expect(localWindowsAccount(" .\\Two Words ", "")).toBe("Two Words");
    expect(localWindowsAccount("管理员", ".")).toBe("管理员");
    for (const [name, domain] of [["CORP\\ops", null], ["ops", "corp.example"], ["ops@corp.example", null], ["o'brien", null], ["a;calc", null], ["$(calc)", null], ["a\"b", null], ["..", null], ["", null]] as const) {
      expect(localWindowsAccount(name, domain)).toBeNull();
    }
  });

  it("fits on the line a Windows server runs", () => {
    expect(windowsAccountScript("x".repeat(64)).length).toBeLessThan(LONGEST_ENCODED_PROGRAM);
  });

  it("is read as Windows keeps it", () => {
    expect(parseWindowsAccount(`﻿${LOCKED}\r\n`)).toEqual({
      state: "locked", unlocksInSeconds: 597,
      failures: [{ from: "msedge.exe", local: true, count: 10 }, { from: "198.51.100.7", local: false, count: 2 }],
    });
    const read = (change: object) => parseWindowsAccount(JSON.stringify({ ...JSON.parse(LOCKED), From: [], ...change }));
    expect(read({ LockSeconds: -1 })).toEqual({ state: "locked", unlocksInSeconds: null, failures: [] });
    expect(read({ LockedFor: null })!.unlocksInSeconds).toBe(600);
    expect(read({ LockedFor: 700 })!.unlocksInSeconds).toBe(0);
    // Lifting the lock of a disabled account would not let anybody in: that is what is said.
    expect(read({ Disabled: true })!.state).toBe("disabled");
    expect(read({ Expired: true })!.state).toBe("expired");
    expect(read({ Locked: false, PasswordExpired: true })!.state).toBe("passwordExpired");
    expect(read({ Locked: false })).toEqual({ state: "usable", unlocksInSeconds: null, failures: [] });
    expect(parseWindowsAccount("The user name could not be found.")).toBeNull();
    expect(parseWindowsAccount("{ not JSON")).toBeNull();
  });
});

describe("why Windows refuses the account", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.server.mockResolvedValue(windows);
    answered(LOCKED);
  });

  it("is asked of the server's Agent, for a server the person may connect to", async () => {
    const state = await readWindowsAccount(session("server:ssh", "command:create"), "w");
    expect(state).toMatchObject({ account: "ops", state: "locked", unlocksInSeconds: 597, canUnlock: true });
    expect(mocks.scope).toHaveBeenCalledWith(expect.anything(), "connect");
    const { command, access } = mocks.run.mock.calls[0]![0];
    expect(access).toEqual({ teamId: "t" });
    expect(decodePowerShellProgram(command)).toContain("'/ops,user'");
    expect((await readWindowsAccount(session("server:ssh"), "w")).canUnlock).toBe(false);
  });

  it("has an answer of its own for a server that is not theirs, has no Agent, or does not say", async () => {
    mocks.server.mockResolvedValueOnce(null);
    await expect(readWindowsAccount(session(), "w")).rejects.toMatchObject({ name: "NotFoundError" });
    mocks.server.mockResolvedValueOnce({ ...windows, managementMode: "DIRECT" });
    await expect(readWindowsAccount(session(), "w")).rejects.toMatchObject({ details: { reason: "agent_required" } });
    mocks.server.mockResolvedValueOnce({ ...windows, username: "CORP\\ops" });
    await expect(readWindowsAccount(session(), "w")).rejects.toMatchObject({ details: { reason: "not_local" } });
    expect(mocks.run).not.toHaveBeenCalled();
    for (const silent of [() => answered("", 1), () => mocks.run.mockResolvedValue({ ok: false, error: "offline" }), () => mocks.run.mockRejectedValue(new Error("timed out"))]) {
      silent();
      await expect(readWindowsAccount(session(), "w")).rejects.toMatchObject({ details: { reason: "unread" } });
    }
  });

  it("is lifted by a command of the person's, at once or for approval, that unlocks and does nothing else", async () => {
    mocks.submit.mockResolvedValue({ id: "c1", status: "APPROVED" });
    await expect(unlockWindowsAccount(session("command:create", "command:execute"), "w")).resolves.toEqual({ commandId: "c1", waitsForApproval: false });
    const filed = mocks.submit.mock.calls[0]![1];
    expect(filed).toMatchObject({ title: "Unlock Windows account: ops", serverIds: ["w"] });
    expect(filed.approvalRequired).toBeUndefined();
    const line = readTemplateCommand(filed.command)!;
    expect(line).toContain("InvokeSet('IsAccountLocked', $false)");
    expect(line).not.toContain("active:yes");
    mocks.submit.mockResolvedValue({ id: "c2", status: "PENDING_APPROVAL" });
    await expect(unlockWindowsAccount(session("command:create"), "w")).resolves.toEqual({ commandId: "c2", waitsForApproval: true });
    expect(mocks.submit.mock.calls[1]![1].approvalRequired).toBe(true);
  });
});
