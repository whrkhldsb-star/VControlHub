import { describe, expect, it, vi } from "vitest";

const servers = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany: servers } } }));

import { assertRunsOnServers, commandRefusal, refusalOnServers } from "../windows-command-line";

const LINUX = { operatingSystem: "LINUX" };
const SCRIPT_AGENT = { operatingSystem: "WINDOWS", agentCapabilities: ["metrics", "command"] };
const NATIVE_AGENT = { operatingSystem: "WINDOWS", agentCapabilities: ["metrics", "command", "long-powershell"] };
const script = (length: number) => `#!powershell\n${"#".repeat(length)}`;

describe("a command that a server would not run as a whole", () => {
  it.each([
    ["echo one\necho two", [SCRIPT_AGENT], "第一行"],
    ["echo one\r\necho two", [LINUX, { operatingSystem: "windows" }], "第一行"],
    ['powershell -Command "\nGet-Date\n"', [NATIVE_AGENT], "第一行"],
    // Only blank lines around it: nothing is lost.
    ["\r\nGet-Date\r\n\r\n", [SCRIPT_AGENT], null],
    ["echo one & echo two", [SCRIPT_AGENT], null],
    ["cd /srv\n./deploy.sh", [LINUX, {}], null],
    ["#!/bin/sh\necho one", [LINUX], null],
  ])("%j on %j: %s", (command, targets, words) => {
    const refusal = commandRefusal(command, targets);
    if (words === null) expect(refusal).toBeNull();
    else expect(refusal).toContain(words);
  });

  it("is one longer than cmd.exe reads, on Windows alone", () => {
    const longest = `echo ${"x".repeat(8_095)}`;
    expect(commandRefusal(longest, [NATIVE_AGENT])).toBeNull();
    expect(commandRefusal(`${longest}x`, [NATIVE_AGENT])).toContain("最长 8100 个字符，这条有 8101 个");
    expect(commandRefusal(`${longest}x`, [LINUX])).toBeNull();
  });

  it("is no PowerShell script on Windows, whatever its lines and its length, where the Agent can hand it on", () => {
    expect(commandRefusal("#!powershell\nGet-Date\nGet-Service\n", [SCRIPT_AGENT, NATIVE_AGENT])).toBeNull();
    expect(commandRefusal(script(9_900), [NATIVE_AGENT])).toBeNull();
    expect(commandRefusal(script(3_000), [SCRIPT_AGENT])).toBeNull();
    expect(commandRefusal(script(3_100), [NATIVE_AGENT, SCRIPT_AGENT])).toContain("有 3100 个字符，所选服务器上的 Agent 最多能运行约 3000 个");
    expect(commandRefusal("#!powershell\nGet-Date", [NATIVE_AGENT, LINUX])).toContain("只能在 Windows 服务器上运行");
    expect(commandRefusal("#!powershell\n \n", [NATIVE_AGENT])).toContain("没有脚本内容");
  });
});

describe("a command that is saved, or waits for a person", () => {
  it("is refused by what its servers run, which is asked only where it matters", async () => {
    servers.mockResolvedValue([LINUX, SCRIPT_AGENT]);
    await expect(assertRunsOnServers("echo one\necho two", ["a", "b"])).rejects.toMatchObject({ status: 400, message: expect.stringContaining("第一行") });
    expect(servers).toHaveBeenCalledWith({ where: { id: { in: ["a", "b"] } }, select: { operatingSystem: true, agentCapabilities: true } });
    await expect(refusalOnServers("#!powershell\nGet-Date", ["a", "b"])).resolves.toContain("只能在 Windows");
    servers.mockResolvedValue([LINUX]);
    await assertRunsOnServers("echo one\necho two", ["a"]);
    servers.mockClear();
    await assertRunsOnServers("echo one", ["a"]);
    expect(servers).not.toHaveBeenCalled();
  });
});
