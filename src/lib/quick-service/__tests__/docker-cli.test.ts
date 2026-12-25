import { beforeEach, describe, expect, it, vi } from "vitest";

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const mockedModule = {
    ...actual,
    execFile: execFileMock,
  };

  return {
    __esModule: true,
    ...mockedModule,
    default: mockedModule,
  };
});

const debug = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logging", async (original) => ({
  ...(await original<typeof import("@/lib/logging")>()),
  createLogger: () => ({ debug }),
}));
vi.mock("@/lib/ssh/server-target", () => ({
  loadEnabledServerForSsh: async () => ({ server: { id: "s", name: "Fixture" }, ssh: {} }),
}));
const remoteExec = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ssh/client", () => ({ execRemoteCommand: remoteExec }));
import { dockerGuidance } from "@/lib/docker/diagnostics";
import { dockerErrorMessage, dockerExec, dockerRun, getDockerEnvironmentStatus, getDockerEnvironmentStatusFor, parseRemoteListeningPorts } from "../docker-cli";

describe("quick-service docker-cli adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    remoteExec.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  });

  it("logs only the Docker operation and server", async () => {
    await dockerExec({ kind: "remote", serverId: "s" }, ["inspect", "qs-alist", "--format", "{{.Config.Env}}"]);
    expect(debug).toHaveBeenCalledWith("remote docker exec", { serverId: "s", serverName: "Fixture", operation: "inspect" });
    expect(JSON.stringify(debug.mock.calls)).not.toContain("Config.Env");
  });

  it("keeps no text of an Agent job that set a container password", async () => {
    await dockerRun({ kind: "remote", serverId: "s" }, ["exec", "qs-alist", "/opt/alist/alist", "admin", "set", "fixture-password"]);
    expect(remoteExec).toHaveBeenCalledWith(expect.objectContaining({ preferAgent: true, redactCommandWhenDone: true }));
    expect(JSON.stringify(debug.mock.calls)).not.toContain("fixture-password");
  });

  describe("dockerErrorMessage", () => {
    it("does not propagate execFile's argv on a silent docker run failure", async () => {
      const args = ["run", "-e", "PASSWORD=fixture-value", "example/demo"];
      const cmd = ["docker", ...args].join(" ");
      execFileMock.mockImplementationOnce((_file, _args, _options, callback) => callback(
        Object.assign(new Error(`Command failed: ${cmd}`), { cmd, stderr: "", stdout: "" }),
      ));
      await expect(dockerRun({ kind: "local" }, args)).rejects.toThrow(/^Docker command failed$/);
    });
    it("prefers stderr, falls back to stdout, then message, then String(error)", () => {
      expect(
        dockerErrorMessage(
          Object.assign(new Error("ignored"), { stderr: "  bad arg  \n", stdout: "  hello  \n" }),
        ),
      ).toBe("bad arg");
      expect(
        dockerErrorMessage(
          Object.assign(new Error("ignored"), { stderr: "", stdout: "  hello  \n" }),
        ),
      ).toBe("hello");
      expect(dockerErrorMessage(new Error("  no stderr  "))).toBe("no stderr");
      expect(dockerErrorMessage("plain string error")).toBe("plain string error");
    });

    it("returns String(error) for non-object inputs", () => {
      expect(dockerErrorMessage(42)).toBe("42");
    });
  });

  describe("getDockerEnvironmentStatus", () => {
    it("reports available + running + version when docker is healthy", async () => {
      execFileMock.mockImplementation(
        (file: string, _args: string[], _opts: unknown, cb: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => {
          cb(null, { stdout: file === "docker" && _args[0] === "--version" ? "Docker version 24.0.7, build afdd53b" : "", stderr: "" });
          return {};
        },
      );

      const status = await getDockerEnvironmentStatus();

      expect(status).toEqual({
        available: true,
        running: true,
        version: "Docker version 24.0.7, build afdd53b",
        message: null,
        installHint: null,
        scope: "hub-host",
      });
      expect(execFileMock).toHaveBeenNthCalledWith(1, "docker", ["--version"], expect.any(Object), expect.any(Function));
      expect(execFileMock).toHaveBeenNthCalledWith(2, "docker", ["info"], expect.any(Object), expect.any(Function));
    });

    it("gives the control plane's installation steps when the executable is missing", async () => {
      execFileMock.mockImplementationOnce(
        (_file: string, _args: string[], _opts: unknown, cb: (error: Error | null) => void) => {
          cb(Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }));
          return {};
        },
      );

      await expect(getDockerEnvironmentStatus()).resolves.toEqual(
        expect.objectContaining({
          available: false,
          running: false,
          version: null,
          dockerIssue: "client",
          installHint: expect.stringContaining("docker version"),
        }),
      );
    });

    it("distinguishes a denied executable from an unavailable daemon", async () => {
      execFileMock.mockImplementationOnce(
        (_file: string, _args: string[], _opts: unknown, cb: (error: Error | null) => void) => {
          cb(Object.assign(new Error("Cannot connect to the Docker daemon"), { code: "EACCES" }));
          return {};
        },
      );

      await expect(getDockerEnvironmentStatus()).resolves.toEqual(
        expect.objectContaining({
          available: false,
          running: false,
          version: null,
          dockerIssue: "permission",
        }),
      );
    });

    it("detects a missing client when the shell only reports not found", async () => {
      execFileMock.mockImplementationOnce(
        (_file: string, _args: string[], _opts: unknown, cb: (error: Error | null) => void) => {
          cb(new Error("docker: not found"));
          return {};
        },
      );

      await expect(getDockerEnvironmentStatus()).resolves.toEqual(
        expect.objectContaining({
          dockerIssue: "client",
        }),
      );
    });
    it("gives Windows-specific actions for installation, startup, and service-account access", async () => {
      const install = await dockerGuidance("client", false, "win32");
      expect(install.installHint).toMatch(/Windows.*Docker Desktop/);
      expect(install.installHint).not.toMatch(/systemctl|get\.docker/);
      expect((await dockerGuidance("daemon", false, "win32")).installHint).toContain("docker info");
      expect((await dockerGuidance("permission", false, "win32")).installHint).toMatch(/命名管道|named pipe/);
      expect((await dockerGuidance("daemon", false, "linux")).installHint).toContain("systemctl status docker");
    });

    it("stops at a transport failure and diagnoses only programs that ran", async () => {
      const target = { kind: "remote" as const, serverId: "s" };
      remoteExec.mockRejectedValueOnce(new Error("SSH permission denied - user@example"));
      const ssh = await getDockerEnvironmentStatusFor(target);
      expect(ssh).toMatchObject({ dockerIssue: "ssh", serverId: "s", available: false });
      expect(ssh.installHint).toContain("SSH");
      expect(JSON.stringify(ssh)).not.toMatch(/user@example|systemctl|Docker Desktop/);
      expect(remoteExec).toHaveBeenCalledTimes(1);
      remoteExec.mockResolvedValueOnce({ exitCode: 127, stderr: "docker: not found" });
      expect(await getDockerEnvironmentStatusFor(target)).toMatchObject({ dockerIssue: "client" });
      for (const [stderr, issue] of [["permission denied connecting to socket", "permission"], ["socket: no such file", "daemon"]]) {
        remoteExec.mockResolvedValueOnce({ exitCode: 0, stdout: "Docker 27" }).mockResolvedValueOnce({ exitCode: 1, stderr });
        expect(await getDockerEnvironmentStatusFor(target)).toMatchObject({ version: "Docker 27", dockerIssue: issue });
      }
    });
  });

  describe("parseRemoteListeningPorts", () => {
    it("normalizes IPv4, IPv6, and netstat endpoints into unique sorted ports", () => {
      expect(parseRemoteListeningPorts([
        "0.0.0.0:443",
        "[::]:22",
        "127.0.0.1.3000",
        "0.0.0.0:443",
        "invalid",
      ].join("\n"))).toEqual([22, 443, 3000]);
    });
  });
});
