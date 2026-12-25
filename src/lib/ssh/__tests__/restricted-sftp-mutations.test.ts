import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ssh/client", () => ({
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => {}),
}));
import { assertSftpPathAccess } from "@/lib/ssh/sftp-access-control";

describe("R13 deep remediation regressions", () => {
  it("prevents restricted SFTP mutations of home root and login-control files", async () => {
    const restrictedSession = {
      userId: "u1",
      username: "op",
      roles: ["operator"],
      permissions: ["server:ssh"],
      currentTeamId: "t1",
      sessionVersion: 1,
    } as unknown as Parameters<typeof assertSftpPathAccess>[0]["session"];
    const target = {
      server: { operatingSystem: "LINUX" },
      ssh: { host: "127.0.0.1", port: 22, username: "ops" },
      rootPath: "/home/ops",
      homeVerified: true,
    } as unknown as NonNullable<Parameters<typeof assertSftpPathAccess>[0]["target"]>;

    for (const blocked of [
      "/home/ops",
      "/home/ops/.ssh/authorized_keys",
      "/home/ops/.bashrc",
      "/home/ops/.config/systemd/user/persist.service",
    ]) {
      await expect(
        assertSftpPathAccess({
          session: restrictedSession,
          serverId: "s1",
          paths: [blocked],
          mutation: true,
          target,
        }),
      ).rejects.toThrow();
    }

    await expect(
      assertSftpPathAccess({
        session: restrictedSession,
        serverId: "s1",
        paths: ["/home/ops/work/app.log"],
        mutation: true,
        target,
      }),
    ).resolves.toBeDefined();
  });
});
