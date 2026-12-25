import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany } } }));

import { assertCommandTargetServersInScope } from "../request-submission";

const ready = {
  enabled: true, teamId: "team", policyTags: [], operatingSystem: "LINUX", onboardingStatus: "READY", managementMode: "DIRECT",
  agentLastSeenAt: null, connectionType: "PASSWORD", sshKeyId: null, password: "secret", hostKeySha256: "SHA256:pin",
};
const offlineSample = (probeStatus: string | null) => [{ isOnline: false, createdAt: new Date(), probeStatus }];
const session = { userId: "u", roles: ["admin" as const], currentTeamId: null };

describe("a command refused for its targets", () => {
  beforeEach(() => findMany.mockReset());

  it("[F-21] calls one target whose host answered while its login failed not manageable", async () => {
    findMany.mockResolvedValue([{ ...ready, id: "s1", name: "web-1", metricSnapshots: offlineSample("ok") }]);
    await expect(assertCommandTargetServersInScope(["s1"], session)).rejects.toThrow(
      "“web-1”无法管理：主机有回应，但平台登录不上，现在无法在它上面执行命令。请检查它的 SSH 服务、登录凭据或 Agent。",
    );
  });

  it("[F-18c] names one target that does not answer as offline, and one without a login by that reason", async () => {
    findMany.mockResolvedValueOnce([{ ...ready, id: "s1", name: "web-1", metricSnapshots: offlineSample("failed") }]);
    await expect(assertCommandTargetServersInScope(["s1"], session)).rejects.toThrow("“web-1”离线：最近一次探测连不上主机。");
    findMany.mockResolvedValueOnce([{ ...ready, id: "s2", name: "db-1", password: null, metricSnapshots: [] }]);
    await expect(assertCommandTargetServersInScope(["s2"], session)).rejects.toThrow("“db-1”没有可用的 SSH 登录");
  });

  it("keeps the one sentence for several unavailable targets", async () => {
    findMany.mockResolvedValue([
      { ...ready, id: "s1", name: "web-1", metricSnapshots: offlineSample("ok") },
      { ...ready, id: "s2", name: "db-1", onboardingStatus: "PENDING", metricSnapshots: [] },
    ]);
    await expect(assertCommandTargetServersInScope(["s1", "s2"], session)).rejects.toThrow("一个或多个目标服务器尚未完成初始化");
  });
});
