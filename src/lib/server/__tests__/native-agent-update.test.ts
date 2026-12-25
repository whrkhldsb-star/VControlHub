import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";

const mocks = vi.hoisted(() => ({ pin: null as unknown, findFirst: vi.fn(), earlierJob: vi.fn(), unlock: vi.fn(), lock: vi.fn(), execute: vi.fn(), audit: vi.fn() }));
vi.mock("../agent/native-release-pin", () => ({ get NATIVE_AGENT_PIN() { return mocks.pin; } }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findFirst: mocks.findFirst }, serverAgentJob: { findFirst: mocks.earlierJob } } }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ tryAcquireAdvisoryLock: mocks.lock }));
vi.mock("@/lib/command/agent-dispatch", () => ({ executeCommandWithAgent: mocks.execute }));
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog: mocks.audit }));
vi.mock("@/lib/config/env", () => ({ config: { app: { baseUrl: "https://hub.example.com" } } }));

import { updateNativeWindowsAgent } from "../agent/native-update";

const build = (arch: string) => ({ name: `vch-agent-windows-${arch}.exe`, size: 4096, sha256: "a".repeat(64) });
const session = { userId: "u", username: "u", currentTeamId: "team", roles: ["admin"], permissions: ["server:write"], mustChangePassword: false } as SessionPayload;
const server = { teamId: "team", agentTokenHash: "hash", agentVersion: "vch-agent/9.8.6", host: "h", port: 1, username: "x", hostKeySha256: null };

describe("updating a native Windows Agent through itself", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pin = { tag: "v9.8.7", windows: { amd64: build("amd64"), arm64: build("arm64") } };
    mocks.findFirst.mockResolvedValue(server);
    mocks.earlierJob.mockResolvedValue(null);
    mocks.lock.mockResolvedValue(mocks.unlock);
  });

  it("runs the job on the very Agent the page showed and records who asked for it", async () => {
    mocks.execute.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    await expect(updateNativeWindowsAgent("win", session)).resolves.toEqual({ version: "vch-agent/9.8.7" });
    expect(mocks.findFirst.mock.calls[0]![0].where).toMatchObject({ id: "win", operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true });
    expect(mocks.execute).toHaveBeenCalledWith(expect.objectContaining({
      serverId: "win", command: expect.stringContaining("/v9.8.7/vch-agent-windows-amd64.exe"), expectedIdentity: expect.objectContaining({ teamId: "team", tokenHash: "hash" }),
    }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "server.agent_update", actorId: "u", teamId: "team", detail: { serverId: "win", from: "vch-agent/9.8.6", to: "vch-agent/9.8.7" } }));
  });

  it.each([
    ["the server is not a Windows server on an Agent the caller may manage", () => mocks.findFirst.mockResolvedValue(null), "切换为 Agent 模式"],
    ["it runs the pinned build already", () => mocks.findFirst.mockResolvedValue({ ...server, agentVersion: "vch-agent/9.8.7" }), "无需更新"],
    ["it runs the script Agent, which a new credential replaces", () => mocks.findFirst.mockResolvedValue({ ...server, agentVersion: "1.5.7" }), "无需更新"],
    ["no build is pinned", () => { mocks.pin = null; }, "尚未固定"],
  ])("asks nothing of the Agent when %s", async (_case, arrange, message) => {
    arrange();
    await expect(updateNativeWindowsAgent("win", session)).rejects.toThrow(message);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each([
    ["the Agent is gone", null, "当前不在线"],
    ["the download is refused", { exitCode: 1, stdout: "", stderr: "The download is not the build this hub pins.\r\n" }, "当前 Agent 保持不变：The download is not the build this hub pins."],
  ])("says why when %s, and records nothing", async (_case, result, message) => {
    mocks.execute.mockResolvedValue(result);
    await expect(updateNativeWindowsAgent("win", session)).rejects.toThrow(message);
    expect(mocks.audit).not.toHaveBeenCalled();
    // The next press is not held up by this one.
    expect(mocks.unlock).toHaveBeenCalledOnce();
  });

  it.each([
    ["another press of the same Agent holds the lock", () => mocks.lock.mockResolvedValue(null)],
    ["an earlier update can still run or is still swapping the program", () => mocks.earlierJob.mockResolvedValue({ id: "job" })],
  ])("[F5] says so and queues nothing when %s", async (_case, arrange) => {
    arrange();
    await expect(updateNativeWindowsAgent("win", session)).rejects.toThrow("已经在更新");
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
