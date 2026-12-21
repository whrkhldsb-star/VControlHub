import { describe, expect, it, vi, beforeEach } from "vitest";

const { mockPrisma, mockExecFile } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    server: { count: vi.fn() },
    storageNode: { count: vi.fn() },
    setting: { findMany: vi.fn() },
  },
  mockExecFile: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("node:child_process", () => ({
  execFile: mockExecFile,
  default: { execFile: mockExecFile },
}));

const { collectSystemHealthChecks, summarizeSystemHealth, resetSystemHealthCachesForTests } = await import("../service");

type ExecFileCallback = (error: Error | null, stdout?: string, stderr?: string) => void;

describe("system health service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSystemHealthCachesForTests();
    mockPrisma.$queryRaw.mockResolvedValue([{ ok: 1 }]);
    mockPrisma.server.count.mockResolvedValue(2);
    mockPrisma.storageNode.count.mockResolvedValue(1);
    mockPrisma.setting.findMany.mockResolvedValue([]);
    mockExecFile.mockImplementation((file: string, args: string[], _options: unknown, cb: ExecFileCallback) => {
      if (file === "git" && args.includes("rev-parse")) { cb(null, "abc123\n", ""); return; }
      if (file === "git" && args.includes("ls-remote")) { cb(null, "abc123456789\trefs/heads/main\n", ""); return; }
      cb(null, "", "");
    });
  });

  it("collects portable deployment and runtime checks without exposing secrets", async () => {
    const result = await collectSystemHealthChecks({ projectRoot: process.cwd() });

    expect(result.checks.length).toBeGreaterThan(4);
    expect(result.checks.some((check) => check.id === "database")).toBe(true);
    expect(result.checks.some((check) => check.id === "runtime-directories")).toBe(true);
    expect(result.checks.some((check) => check.id === "git-sync")).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/postgres:\/\/[^\s]+:[^\s]+@/i);
  });

  it("accepts the same enabled values as the notification transports", async () => {
    mockPrisma.setting.findMany.mockResolvedValueOnce([
      { key: "smtp.enabled", value: "YES" }, { key: "smtp.host", value: "smtp.example" }, { key: "smtp.from", value: "n@example.org" },
      { key: "telegram.enabled", value: "1" }, { key: "telegram.botToken", value: "token" }, { key: "telegram.chatId", value: "123" },
    ]);
    const { checks } = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    expect(checks.find(row => row.id === "notification-settings")).toMatchObject({ status: "healthy", params: { count: 2 } });
    // Only the keys the transports read: no other prefix names a channel.
    expect(mockPrisma.setting.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: [{ key: { startsWith: "smtp." } }, { key: { startsWith: "telegram." } }] },
    }));
  });

  it("distinguishes a failed inventory read and ignores unconfigured notification defaults", async () => {
    mockPrisma.storageNode.count.mockRejectedValueOnce(new Error("offline"));
    mockPrisma.setting.findMany.mockResolvedValueOnce([{ key: "smtp.requireTls", value: "false" }]);
    const { checks } = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    expect(checks.find(row => row.id === "storage-inventory")?.messageCode).toBe("unavailable");
    expect(checks.find(row => row.id === "notification-settings")?.status).toBe("warning");
  });

  it("reports git-sync healthy when the local HEAD and origin/main are the same commit at different hash lengths", async () => {
    const full = "b27f9b90536ebf3449c280e9fa3e4ec6944c9675";
    mockExecFile.mockImplementation((file: string, args: string[], _options: unknown, cb: ExecFileCallback) => {
      if (file === "git" && args.includes("rev-parse")) { cb(null, `${full}\n`, ""); return; }
      if (file === "git" && args.includes("ls-remote")) { cb(null, `${full}\trefs/heads/main\n`, ""); return; }
      cb(null, "", "");
    });
    const result = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    const git = result.checks.find((check) => check.id === "git-sync");
    expect(git?.status).toBe("healthy");
    expect(git?.messageCode).toBe("synced");
    expect(git?.params).toEqual({ head: "b27f9b9" });
  });

  it("reports git-sync warning only when origin/main is a different commit", async () => {
    mockExecFile.mockImplementation((file: string, args: string[], _options: unknown, cb: ExecFileCallback) => {
      if (file === "git" && args.includes("rev-parse")) { cb(null, "b27f9b90536ebf3449c280e9fa3e4ec6944c9675\n", ""); return; }
      if (file === "git" && args.includes("ls-remote")) { cb(null, "3a66eff0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/main\n", ""); return; }
      cb(null, "", "");
    });
    const result = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    const git = result.checks.find((check) => check.id === "git-sync");
    expect(git?.status).toBe("warning");
    expect(git?.params).toEqual({ head: "b27f9b9", remote: "3a66eff" });
  });

  it("scopes inventory counts to the caller's team for non-admins", async () => {
    await collectSystemHealthChecks({
      projectRoot: process.cwd(),
      session: { userId: "u1", roles: ["viewer"], currentTeamId: "team-x" },
    });

    // A team viewer must not see the platform-wide totals — serverTeamWhere
    // pins servers to their team, teamWhere lets storage include shared (null).
    expect(mockPrisma.server.count).toHaveBeenCalledWith({ where: expect.objectContaining({ AND: expect.arrayContaining([{ teamId: "team-x" }]) }) });
    expect(mockPrisma.storageNode.count).toHaveBeenCalledWith({
      where: { teamId: "team-x" },
    });
  });

  it("counts the full fleet for global managers", async () => {
    await collectSystemHealthChecks({
      projectRoot: process.cwd(),
      session: { userId: "admin", roles: ["admin"], currentTeamId: null },
    });

    expect(mockPrisma.server.count).toHaveBeenCalledWith({ where: { team: { isNot: { deletedAt: { not: null } } } } });
    expect(mockPrisma.storageNode.count).toHaveBeenCalledWith({ where: {} });
  });

  it("hides platform-internal checks (services, env, git, notifications) from non-manager health:read users", async () => {
    const result = await collectSystemHealthChecks({
      projectRoot: process.cwd(),
      session: { userId: "u1", roles: ["viewer"], currentTeamId: "team-x" },
    });

    const ids = result.checks.map((check) => check.id);
    // Tenant-relevant reassurance checks remain visible…
    expect(ids).toContain("database");
    expect(ids).toContain("server-inventory");
    expect(ids).toContain("runtime-directories");
    // …but control-plane fingerprinting is withheld.
    expect(ids).not.toContain("git-sync");
    expect(ids).not.toContain("env-database-url");
    expect(ids).not.toContain("next-service");
    expect(ids).not.toContain("notification-settings");
    // No systemctl / git probing is even attempted for a plain viewer.
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("exposes platform-internal checks to global managers", async () => {
    const result = await collectSystemHealthChecks({
      projectRoot: process.cwd(),
      session: { userId: "admin", roles: ["admin"], currentTeamId: null },
    });

    const ids = result.checks.map((check) => check.id);
    expect(ids).toContain("git-sync");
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

  it("marks git sync as warning when origin/main differs from local head", async () => {
    mockExecFile.mockImplementation((file: string, args: string[], _options: unknown, cb: ExecFileCallback) => {
      if (file === "git" && args.includes("rev-parse")) { cb(null, "abc123\n", ""); return; }
      if (file === "git" && args.includes("ls-remote")) { cb(null, "def456789012\trefs/heads/main\n", ""); return; }
      cb(null, "", "");
    });

    const result = await collectSystemHealthChecks({ projectRoot: process.cwd() });
    const gitSync = result.checks.find((check) => check.id === "git-sync");

    expect(gitSync?.status).toBe("warning");
    expect(gitSync?.message).toContain("Local abc123 does not match origin/main def4567");
  });
});
