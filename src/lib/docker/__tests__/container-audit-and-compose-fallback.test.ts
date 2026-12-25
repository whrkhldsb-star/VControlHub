// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  csrfFetch: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  requireApiPermission: vi.fn(),
  requireApiSession: vi.fn(),
  requirePagePermission: vi.fn(),
  writeAuditLog: vi.fn(),
  auditUserAction: vi.fn(),
  auditSystemAction: vi.fn(),
  assertUserInActorScope: vi.fn(),
  assertServerTeamAccess: vi.fn(),
  dockerRequest: vi.fn(),
  runFile: vi.fn(),
  recentRuns: vi.fn(),
  prisma: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    user: { findUnique: vi.fn(), update: vi.fn() },
    playbook: { findMany: vi.fn(), findFirst: vi.fn() },
    commandTemplate: { count: vi.fn(), findMany: vi.fn(), createMany: vi.fn() },
    server: { findMany: vi.fn() },
    quickService: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, isUniqueViolation: () => false }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: mocks.refresh }),
  usePathname: () => "/users",
}));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: mocks.requireApiSession,
  isSessionPayload: (value: unknown) => !(value instanceof Response),
}));
vi.mock("@/lib/auth/audit-log", () => ({
  writeAuditLog: mocks.writeAuditLog,
  auditUserAction: mocks.auditUserAction,
  auditSystemAction: mocks.auditSystemAction,
}));
vi.mock("@/lib/user/row-lock", () => ({ assertCurrentUserManager: vi.fn(), lockManagedAccount: vi.fn() }));
vi.mock("@/lib/auth/team-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/team-scope")>()),
  assertUserInActorScope: mocks.assertUserInActorScope,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  accountWideLockedUntilAsync: vi.fn(async () => null),
}));
vi.mock("@/lib/auth/login-lockout", () => ({ clearAccountLoginLockoutsAsync: vi.fn() }));
vi.mock("@/lib/server/team-access", () => ({ assertServerTeamAccess: mocks.assertServerTeamAccess }));
vi.mock("@/lib/docker/engine-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/docker/engine-client")>()),
  dockerRequest: mocks.dockerRequest,
}));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  // Callback-style execFile, so the real util.promisify in compose-projects works on it.
  const execFile = (
    file: string,
    args?: string[] | object,
    options?: object | ((err: Error | null, stdout: string, stderr: string) => void),
    callback?: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const argv = Array.isArray(args) ? args : [];
    const done = typeof options === "function" ? options : callback;
    Promise.resolve().then(() => mocks.runFile(file, argv)).then(
      (result: { stdout?: string; stderr?: string }) => done?.(null, String(result?.stdout ?? ""), String(result?.stderr ?? "")),
      (error: Error) => done?.(error, "", ""),
    );
    return undefined;
  };
  return { ...actual, execFile, default: { ...actual, execFile } };
});
import {
  buildComposeCliArgs,
  composeUnavailableMessage,
  isComposeCliMissingError,
  isComposeConfigMissingError,
  runComposeProjectAction,
} from "@/lib/docker/compose-projects";
import { hubHostDockerScope, remoteVpsDockerScope } from "@/lib/docker/engine-client";
const containersRoute = await import("@/app/api/docker/containers/route");

const admin = { userId: "admin1", username: "root", roles: ["admin"], mustChangePassword: false, currentTeamId: null, user: { id: "admin1" } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.$transaction.mockImplementation(async (run: (db: typeof mocks.prisma) => unknown) => run(mocks.prisma));
  mocks.requireApiPermission.mockResolvedValue({ session: admin });
  mocks.requireApiSession.mockResolvedValue(admin);
  mocks.assertUserInActorScope.mockResolvedValue(undefined);
  mocks.recentRuns.mockResolvedValue({});
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("S5-9: container actions record the container's name and image", () => {
  it("keeps the image of a removed container in its audit row", async () => {
    const tenant = { userId: "u7", username: "ops", roles: [], permissions: ["docker:manage"], currentTeamId: "team-a" };
    mocks.requireApiPermission.mockResolvedValue({ session: tenant });
    mocks.assertServerTeamAccess.mockResolvedValue({ ok: true, server: { id: "srv", teamId: "team-a" } });
    const scope = remoteVpsDockerScope("srv", "server");
    mocks.dockerRequest
      // Asked before the removal: a removed container cannot be looked up.
      .mockResolvedValueOnce({ scope, result: { ok: true, status: 200, data: { Name: "/shop-web", Config: { Image: "nginx:1.27" } } } })
      .mockResolvedValueOnce({ scope, result: { ok: true, status: 204, data: {} } });
    const response = await containersRoute.POST(new NextRequest("http://local/api/docker/containers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "abc123", action: "remove", serverId: "srv" }),
    }));
    expect(response.status).toBe(200);
    expect(mocks.dockerRequest.mock.calls.map(([path]) => path)).toEqual(["/containers/abc123/json", "/containers/abc123?force=true"]);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u7", "docker.container.remove", {
      containerId: "abc123", containerName: "shop-web", image: "nginx:1.27", serverId: "srv", status: 204, ok: true,
    }, "WARNING", "team-a");
  });
});

describe("S5-10: Compose runs through docker-compose where the plugin is missing, and says what to install", () => {
  const container = (labels: Record<string, string>) => ({
    Id: "c1", Names: ["/site-web-1"], State: "running", Status: "Up", Image: "nginx:latest",
    Labels: { "com.docker.compose.project": "site", "com.docker.compose.service": "web", ...labels },
  });
  const withConfig = container({ "com.docker.compose.project.config_files": "/srv/site/compose.yml" });
  const listing = (data: unknown[]) => ({ scope: hubHostDockerScope, result: { ok: true, status: 200, data } });
  const notADockerCommand = () => Object.assign(new Error("exit 1"), { code: 1, stdout: "", stderr: "docker: 'compose' is not a docker command." });

  it("builds the standalone command with the same project, files and action", () => {
    const plugin = buildComposeCliArgs("site", "up", { configFiles: "/srv/site/compose.yml" });
    const standalone = buildComposeCliArgs("site", "up", { configFiles: "/srv/site/compose.yml" }, "standalone");
    expect(plugin.argv).toEqual(["docker", "compose", "-p", "site", "-f", "/srv/site/compose.yml", "up", "-d", "--remove-orphans"]);
    expect(standalone.argv).toEqual(["docker-compose", "-p", "site", "-f", "/srv/site/compose.yml", "up", "-d", "--remove-orphans"]);
    // docker-compose 1.x has no --format.
    expect(buildComposeCliArgs("site", "ps", {}, "standalone").argv).toEqual(["docker-compose", "-p", "site", "ps"]);
    expect(standalone.remoteCommand).toBe("'docker-compose' '-p' 'site' '-f' '/srv/site/compose.yml' 'up' '-d' '--remove-orphans'");
  });

  it("tells a missing Compose from a missing project file, and both from an ordinary failure", () => {
    expect(isComposeCliMissingError("sh: 1: docker-compose: not found")).toBe(true);
    expect(isComposeCliMissingError("bash: docker-compose: command not found")).toBe(true);
    expect(isComposeCliMissingError("docker: 'compose' is not a docker command.")).toBe(true);
    expect(isComposeCliMissingError("no configuration file provided: not found")).toBe(false);
    expect(isComposeConfigMissingError("no configuration file provided: not found")).toBe(true);
    expect(isComposeConfigMissingError("docker: 'compose' is not a docker command.")).toBe(false);
    const daemonError = "Error response from daemon: network site_default not found";
    expect(isComposeCliMissingError(daemonError) || isComposeConfigMissingError(daemonError)).toBe(false);
  });

  it("brings a project up with docker-compose when docker compose is not there", async () => {
    mocks.dockerRequest.mockResolvedValue(listing([withConfig]));
    mocks.runFile.mockImplementation(async (file: string) => {
      if (file === "docker") throw notADockerCommand();
      return { stdout: "Creating site_web_1 ... done", stderr: "" };
    });
    const result = await runComposeProjectAction({ project: "site", action: "up" });
    expect(result).toMatchObject({ mode: "compose-cli", action: "up", project: "site" });
    expect(mocks.runFile.mock.calls.map(([file, argv]) => [file, ...(argv as string[])].join(" "))).toEqual([
      "docker compose -p site -f /srv/site/compose.yml up -d --remove-orphans",
      "docker-compose -p site -f /srv/site/compose.yml up -d --remove-orphans",
    ]);
  });

  it("says to install Compose when neither way of running it is there", async () => {
    mocks.dockerRequest.mockResolvedValue(listing([withConfig]));
    mocks.runFile.mockImplementation(async (file: string) => {
      if (file === "docker") throw notADockerCommand();
      throw Object.assign(new Error("spawn docker-compose ENOENT"), { code: "ENOENT" });
    });
    await expect(runComposeProjectAction({ project: "site", action: "up" })).rejects.toThrow(/docker-compose-plugin/);
    // Nothing was started through the Engine in its place: `up` applies a configuration the Engine cannot.
    expect(mocks.dockerRequest).toHaveBeenCalledTimes(1);
  });

  it("names the project's files when Compose runs but cannot read them here, without trying docker-compose", async () => {
    mocks.dockerRequest.mockResolvedValue(listing([withConfig]));
    mocks.runFile.mockRejectedValue(Object.assign(new Error("exit 1"), { code: 1, stderr: "no configuration file provided: not found" }));
    await expect(runComposeProjectAction({ project: "site", action: "up" })).rejects.toThrow("/srv/site/compose.yml");
    expect(mocks.runFile).toHaveBeenCalledTimes(1);
  });

  it("says where the configuration is unknown when the containers do not record it", async () => {
    mocks.dockerRequest.mockResolvedValue(listing([container({})]));
    const refusal = await runComposeProjectAction({ project: "site", action: "up" }).catch((error: unknown) => error as Error);
    expect(refusal.message).toBe(composeUnavailableMessage("site", "unknown-config", null));
    expect(refusal.message).toContain("site");
    expect(mocks.runFile).not.toHaveBeenCalled();
  });

  it("ships docker-compose in the image next to Debian's docker.io", () => {
    const dockerfile = readFileSync(join(process.cwd(), "Dockerfile"), "utf8");
    const runtime = dockerfile.slice(dockerfile.indexOf("AS runner"));
    expect(runtime).toMatch(/^\s+docker\.io \\$/m);
    expect(runtime).toMatch(/^\s+docker-compose \\$/m);
  });
});
