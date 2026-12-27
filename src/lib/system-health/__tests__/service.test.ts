import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";

const { mockPrisma, mockExecFile } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    server: { count: vi.fn() },
    storageNode: { count: vi.fn() },
    workerRuntime: { findMany: vi.fn(async () => [] as Array<Record<string, unknown>>) },
    setting: { findMany: vi.fn() },
  },
  mockExecFile: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("node:child_process", () => ({
  execFile: mockExecFile,
  default: { execFile: mockExecFile },
}));

const { summarizeSystemHealth } = await import("../report");
const { collectSystemHealthChecks, resetSystemHealthCachesForTests } = await import("../service");

type ExecFileCallback = (error: Error | null, stdout?: string, stderr?: string) => void;

describe("system health service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSystemHealthCachesForTests();
    vi.stubEnv("DATABASE_URL", "postgresql://user@127.0.0.1:5432/hub");
    mockPrisma.$queryRaw.mockResolvedValue([{ room: 90 }]);
    mockPrisma.server.count.mockResolvedValue(2);
    mockPrisma.storageNode.count.mockResolvedValue(1);
    mockPrisma.setting.findMany.mockResolvedValue([]);
    mockExecFile.mockImplementation((file: string, args: string[], _options: unknown, cb: ExecFileCallback) => {
      if (file === "git" && args.includes("rev-parse")) { cb(null, "abc123\n", ""); return; }
      if (file === "git" && args.includes("ls-remote")) { cb(null, "abc123456789\trefs/heads/main\n", ""); return; }
      cb(null, "", "");
    });
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  it("checks real worker heartbeats inside Compose and omits the host service manager", async () => {
    vi.stubEnv("VCONTROLHUB_DEPLOY_MODE", "compose");
    const session = { userId: "admin", roles: ["admin" as const], currentTeamId: null };
    const { checks } = await collectSystemHealthChecks({ session, platform: "linux" });
    expect(checks.some(check => check.id.endsWith("-service"))).toBe(false);
    expect(mockExecFile.mock.calls.some(([file]) => file === "systemctl")).toBe(false);
    expect(checks.find(check => check.id === "worker-heartbeats")).toMatchObject({ status: "critical", params: { healthy: 0 } });
    mockPrisma.workerRuntime.findMany.mockResolvedValueOnce([{
      workerId: "backup", status: "RUNNING", instanceId: "private-host", lastError: "private error",
      startedAt: new Date(), lastHeartbeatAt: new Date(),
    }]);
    const result = await collectSystemHealthChecks({ session });
    const workers = result.checks.find(check => check.id === "worker-heartbeats");
    expect(workers).toMatchObject({ status: "warning", params: { healthy: 1 } });
    expect(workers?.detail?.split(", ")).not.toContain("backup");
    expect(JSON.stringify(workers)).not.toContain("private");
  });

  it("reserves platform worker details for administrators with task access", async () => {
    for (const session of [
      { userId: "customer", roles: [], currentTeamId: "team", permissions: ["task:read" as const] },
      { userId: "admin", roles: ["admin" as const], currentTeamId: null, permissions: ["health:read" as const] },
    ]) {
      const report = await collectSystemHealthChecks({ session });
      expect(report.checks.some(check => check.id === "worker-heartbeats")).toBe(false);
    }
    expect(mockPrisma.workerRuntime.findMany).not.toHaveBeenCalled();
  });

  it("collects portable deployment and runtime checks without exposing secrets", async () => {
    const result = await collectSystemHealthChecks({ projectRoot: process.cwd() });

    expect(result.checks.length).toBeGreaterThan(4);
    expect(result.checks.some((check) => check.id === "database")).toBe(true);
    expect(result.checks.some((check) => check.id === "data-directories")).toBe(true);
    expect(result.checks.some((check) => check.id === "installed-version")).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/postgres:\/\/[^\s]+:[^\s]+@/i);
  });

  it.each([[90, "healthy"], [20, "warning"]])("says whether PostgreSQL's room for %i connections is enough", async (room, status) => {
    mockPrisma.$queryRaw.mockResolvedValue([{ room }]);
    const { checks } = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    const check = checks.find((entry) => entry.id === "database-connections");
    expect(check).toMatchObject({ status, messageCode: status, params: { room } });
    expect(Number(check!.params!.needed)).toBeGreaterThan(20);
  });

  it.each([[0, "healthy"], [3, "warning"]])("says whether the audit log misses records (%i of them)", async (count, status) => {
    mockPrisma.$queryRaw.mockResolvedValue([{ room: 90, count }]);
    const { checks } = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    expect(checks.find((entry) => entry.id === "audit-records")).toMatchObject({ status, messageCode: status, params: { count } });
  });

  it("leaves a database that does not answer to its own check", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connect ECONNREFUSED"));
    const { checks } = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    expect(checks.find((entry) => entry.id === "database")).toMatchObject({ status: "critical" });
    expect(checks.some((entry) => entry.id === "database-connections")).toBe(false);
  });

  it.each([
    [{ code: "P2010", meta: { code: "53300" } }, "capacity"],
    [{ code: "28P01" }, "access"],
    [{ errorCode: "P1003" }, "missing"],
    [{ code: "P2024" }, "timeout"],
    [{}, "critical"],
  ] as const)("reports only the database failure category for %o", async (metadata, category) => {
    const error = Object.assign(new Error("postgresql://service:private@host/hub?token=private\nSELECT private"), metadata);
    mockPrisma.$queryRaw.mockRejectedValue(error);
    const report = await collectSystemHealthChecks();
    expect(report.checks.find(check => check.id === "database")).toMatchObject({ status: "critical", messageCode: category });
    expect(JSON.stringify(report)).not.toContain("private");
    expect(mockPrisma.server.count).not.toHaveBeenCalled();
    expect(mockPrisma.storageNode.count).not.toHaveBeenCalled();
    expect(mockPrisma.setting.findMany).not.toHaveBeenCalled();
    expect(report.checks.some(check => check.id === "installed-version")).toBe(true);
  });

  it("distinguishes unavailable channel settings from unconfigured channels", async () => {
    mockPrisma.setting.findMany.mockRejectedValueOnce(new Error("offline"));
    const { checks } = await collectSystemHealthChecks();
    expect(checks.find(check => check.id === "notification-settings")?.messageCode).toBe("unavailable");
  });

  it("accepts the same enabled values as the notification transports", async () => {
    mockPrisma.setting.findMany.mockResolvedValueOnce([
      { key: "smtp.enabled", value: "YES" }, { key: "smtp.host", value: "smtp.example" }, { key: "smtp.from", value: "n@example.org" },
      { key: "telegram.enabled", value: "1" }, { key: "telegram.botToken", value: "token" }, { key: "telegram.chatId", value: "123" },
      { key: "wechat.enabled", value: "true" }, { key: "wechat.key", value: "sealed" },
      { key: "qq.enabled", value: "true" }, { key: "qq.appId", value: "102012345" }, { key: "qq.appSecret", value: "sealed" }, { key: "qq.openId", value: "" },
    ]);
    const { checks } = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    expect(checks.find(row => row.id === "notification-settings")).toMatchObject({ status: "healthy", params: { count: 3, channels: "email,telegram,wechat" } });
  });

  it("distinguishes a failed inventory read and ignores unconfigured notification defaults", async () => {
    mockPrisma.storageNode.count.mockRejectedValueOnce(new Error("offline"));
    mockPrisma.setting.findMany.mockResolvedValueOnce([{ key: "smtp.requireTls", value: "false" }]);
    const { checks } = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    expect(checks.find(row => row.id === "storage-inventory")?.messageCode).toBe("unavailable");
    expect(checks.find(row => row.id === "notification-settings")?.status).toBe("warning");
  });

  it("shows the running archive even inside a different checkout without querying GitHub", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "vch-health-build-"));
    await mkdir(join(projectRoot, ".next"));
    await writeFile(join(projectRoot, ".next/BUILD_ID"), "archive");
    await writeFile(join(projectRoot, ".next/vch-release.json"), JSON.stringify({
      buildId: "archive", version: "1.2.3", commit: "e".repeat(40),
    }));
    const { checks } = await collectSystemHealthChecks({ projectRoot });
    expect(checks.find(check => check.id === "installed-version")).toMatchObject({
      messageCode: "build", params: { build: "VControlHub v1.2.3 · eeeeeeeeeeee" },
    });
    expect(mockExecFile.mock.calls.some(([file]) => file === "git")).toBe(false);
  });

  it.each([
    ["the newest commit", "b27f9b90536ebf3449c280e9fa3e4ec6944c9675", "b27f9b90536ebf3449c280e9fa3e4ec6944c9675\trefs/heads/main", "latest", { head: "b27f9b9" }],
    ["one older than origin/main", "b27f9b90536ebf3449c280e9fa3e4ec6944c9675", "3a66eff0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/main", "differs", { head: "b27f9b9", remote: "3a66eff" }],
    ["one while GitHub is out of reach", "b27f9b90536ebf3449c280e9fa3e4ec6944c9675", null, "no-remote", { head: "b27f9b9" }],
    ["no repository at all", null, null, "no-git", undefined],
  ])("names the installed version without calling it a problem: %s", async (_case, head, remote, messageCode, params) => {
    mockExecFile.mockImplementation((file: string, args: string[], _options: unknown, cb: ExecFileCallback) => {
      const line = args.includes("rev-parse") ? head : args.includes("ls-remote") ? remote : "";
      if (file === "git" && line === null) { cb(Object.assign(new Error("exit 128"), { code: 128 }), "", ""); return; }
      cb(null, file === "git" ? `${line}\n` : "", "");
    });
    const { checks } = await collectSystemHealthChecks({ projectRoot: "/opt/console" });
    const version = checks.find((check) => check.id === "installed-version");
    expect(version).toMatchObject({ status: "healthy", messageCode });
    expect(version?.params).toEqual(params);
    // The program directory belongs to root, not to the account the site runs under: Git has to be told it is safe.
    expect(mockExecFile).toHaveBeenCalledWith("git", ["-c", "safe.directory=*", "-C", "/opt/console", "rev-parse", "HEAD"], expect.any(Object), expect.any(Function));
  });

  it("scopes inventory counts to the caller's team for non-admins", async () => {
    await collectSystemHealthChecks({
      projectRoot: process.cwd(),
      session: { userId: "u1", roles: ["viewer"], currentTeamId: "team-x" },
    });

    expect(mockPrisma.server.count).toHaveBeenCalledWith({ where: expect.objectContaining({ AND: expect.arrayContaining([{ teamId: "team-x" }]) }) });
    expect(mockPrisma.storageNode.count).toHaveBeenCalledWith({
      where: { teamId: "team-x", team: { deletedAt: null } },
    });
  });

  it("counts the live fleet for global managers", async () => {
    await collectSystemHealthChecks({
      projectRoot: process.cwd(),
      session: { userId: "admin", roles: ["admin"], currentTeamId: null },
    });

    expect(mockPrisma.server.count).toHaveBeenCalledWith({ where: { team: { isNot: { deletedAt: { not: null } } } } });
    expect(mockPrisma.storageNode.count).toHaveBeenCalledWith({ where: { team: { isNot: { deletedAt: { not: null } } } } });
  });

  it("checks the platform's own services, configuration and version", async () => {
    const result = await collectSystemHealthChecks({
      projectRoot: process.cwd(),
      session: { userId: "admin", roles: ["admin"], currentTeamId: null },
    });

    const ids = result.checks.map((check) => check.id);
    expect(ids).toContain("installed-version");
    expect(ids).toContain("env-database-url");
    expect(ids).toContain("next-service");
  });

  it("summarizes warning and critical checks", () => {
    expect(summarizeSystemHealth([
      { id: "ok", label: "OK", status: "healthy", message: "ok" },
      { id: "warn", label: "Warn", status: "warning", message: "warn" },
      { id: "bad", label: "Bad", status: "critical", message: "bad" },
    ])).toMatchObject({ total: 3, healthy: 1, warning: 1, critical: 1, overall: "critical" });
  });

  it("checks the production VControlHub service units instead of legacy whrkhldsb units", async () => {
    mockExecFile.mockImplementation((file: string, args: string[], _options: unknown, cb: ExecFileCallback) => {
      if (file === "systemctl" && args.join(" ") === "is-active vcontrolhub-next.service") { cb(null, "active\n", ""); return; }
      if (file === "systemctl" && args.join(" ") === "is-active vcontrolhub-worker.service") { cb(null, "active\n", ""); return; }
      if (file === "systemctl" && args.join(" ") === "is-active vcontrolhub-ssh-ws.service") { cb(null, "active\n", ""); return; }
      if (file === "systemctl" && args.join(" ") === "is-active whrkhldsb-next.service") { cb(null, "inactive\n", ""); return; }
      if (file === "systemctl" && args.join(" ") === "is-active whrkhldsb-ssh-ws.service") { cb(null, "inactive\n", ""); return; }
      if (file === "git" && args.includes("rev-parse")) { cb(null, "abc123\n", ""); return; }
      if (file === "git" && args.includes("ls-remote")) { cb(null, "abc123456789\trefs/heads/main\n", ""); return; }
      cb(null, "", "");
    });

    const result = await collectSystemHealthChecks({ projectRoot: process.cwd(), platform: "linux" });

    expect(mockExecFile).toHaveBeenCalledWith("systemctl", ["is-active", "vcontrolhub-next.service"], expect.any(Object), expect.any(Function));
    expect(mockExecFile).toHaveBeenCalledWith("systemctl", ["is-active", "vcontrolhub-worker.service"], expect.any(Object), expect.any(Function));
    expect(mockExecFile).toHaveBeenCalledWith("systemctl", ["is-active", "vcontrolhub-ssh-ws.service"], expect.any(Object), expect.any(Function));
    expect(mockExecFile).not.toHaveBeenCalledWith("systemctl", ["is-active", "whrkhldsb-next.service"], expect.any(Object), expect.any(Function));
    expect(result.checks.find((check) => check.id === "next-service")).toMatchObject({
      status: "healthy",
      message: expect.stringContaining("vcontrolhub-next.service"),
    });
    expect(result.checks.find((check) => check.id === "worker-service")).toMatchObject({
      status: "healthy",
      message: expect.stringContaining("vcontrolhub-worker.service"),
    });
    expect(result.checks.find((check) => check.id === "ssh-ws-service")).toMatchObject({
      status: "healthy",
      message: expect.stringContaining("vcontrolhub-ssh-ws.service"),
    });
  });

  it("checks the units of an install under another slug, as the installer names them", async () => {
    // SERVICE_PREFIX follows APP_SLUG: with fixed "vcontrolhub-" names such
    // an install showed its three running services as stopped (critical).
    vi.stubEnv("APP_SLUG", "my-console");
    try {
      mockExecFile.mockImplementation((file: string, args: string[], _options: unknown, cb: ExecFileCallback) => {
        if (file === "systemctl" && /^is-active my-console-(next|worker|ssh-ws)\.service$/.test(args.join(" "))) { cb(null, "active\n", ""); return; }
        if (file === "systemctl" && args.join(" ") === "is-active caddy.service") { cb(null, "active\n", ""); return; }
        // A unit systemd does not know: "inactive", exit 4.
        if (file === "systemctl") { cb(Object.assign(new Error("exit 4"), { code: 4 }), "inactive\n", ""); return; }
        if (file === "git" && args.includes("rev-parse")) { cb(null, "abc123\n", ""); return; }
        if (file === "git" && args.includes("ls-remote")) { cb(null, "abc123456789\trefs/heads/main\n", ""); return; }
        cb(null, "", "");
      });

      const result = await collectSystemHealthChecks({ projectRoot: process.cwd(), platform: "linux" });

      for (const id of ["next-service", "worker-service", "ssh-ws-service", "caddy-service"]) {
        expect(result.checks.find((check) => check.id === id)).toMatchObject({ status: "healthy" });
      }
      expect(result.checks.find((check) => check.id === "worker-service")?.params).toEqual({ unit: "my-console-worker.service" });
      expect(mockExecFile).not.toHaveBeenCalledWith("systemctl", ["is-active", "vcontrolhub-next.service"], expect.any(Object), expect.any(Function));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
