import { beforeEach, describe, expect, it, vi } from "vitest";

const { execFileSyncMock, execFileMock, spawnSyncMock } = vi.hoisted(() => ({
	execFileSyncMock: vi.fn(),
	execFileMock: vi.fn(),
	spawnSyncMock: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("child_process")>();
	const mockedModule = {
		...actual,
		execFileSync: execFileSyncMock,
		execFile: execFileMock,
		spawnSync: spawnSyncMock,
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
vi.mock("@/lib/ssh/client", () => ({ execRemoteCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }));
import { dockerErrorMessage, dockerExec, dockerExecSync, dockerRun, getContainerHealth, getContainerLogTail, getDockerEnvironmentStatus, parseRemoteListeningPorts } from "../docker-cli";

describe("quick-service docker-cli adapter", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("logs only the Docker operation and server when setting a container password", async () => {
		await dockerExec({ kind: "remote", serverId: "s" }, ["exec", "qs-alist", "/opt/alist/alist", "admin", "set", "fixture-password"]);
		expect(debug).toHaveBeenCalledWith("remote docker exec", { serverId: "s", serverName: "Fixture", operation: "exec" });
		expect(JSON.stringify(debug.mock.calls)).not.toContain("fixture-password");
	});

	describe("dockerExecSync", () => {
		it("forwards args to docker with the documented sync stdio/encoding/timeout", () => {
			execFileSyncMock.mockReturnValueOnce("docker version output");

			const result = dockerExecSync(["version"]);

			expect(result).toBe("docker version output");
			expect(execFileSyncMock).toHaveBeenCalledWith(
				"docker",
				["version"],
				expect.objectContaining({ timeout: 30_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
			);
		});

		it("respects a caller-provided timeout when given", () => {
			execFileSyncMock.mockReturnValueOnce("");

			dockerExecSync(["pull", "alpine"], 5_000);

			expect(execFileSyncMock).toHaveBeenCalledWith(
				"docker",
				["pull", "alpine"],
				expect.objectContaining({ timeout: 5_000 }),
			);
		});

		it("propagates execFileSync errors untouched so callers can recover", () => {
			const boom = Object.assign(new Error("docker not running"), { code: "EACCES" });
			execFileSyncMock.mockImplementationOnce(() => {
				throw boom;
			});

			expect(() => dockerExecSync(["info"])).toThrow(boom);
		});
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

	describe("getContainerHealth", () => {
		it("returns the trimmed docker inspect health/status string", () => {
			execFileSyncMock.mockReturnValueOnce("  running  \n");

			expect(getContainerHealth("qs-alist")).toBe("running");
			expect(execFileSyncMock).toHaveBeenCalledWith(
				"docker",
				["inspect", "--format={{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", "qs-alist"],
				expect.objectContaining({ timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
			);
		});

		it("returns null when docker inspect throws (container missing/daemon down)", () => {
			execFileSyncMock.mockImplementationOnce(() => {
				throw new Error("No such object: qs-missing");
			});

			expect(getContainerHealth("qs-missing")).toBeNull();
		});

		it("returns null when docker inspect returns an empty string", () => {
			execFileSyncMock.mockReturnValueOnce("   \n");

			expect(getContainerHealth("qs-empty")).toBeNull();
		});
	});

	describe("getContainerLogTail", () => {
		it("returns the trimmed last 20 log lines when present", () => {
			spawnSyncMock.mockReturnValueOnce({
				error: undefined,
				stdout: "line1\nline2\nline3\n",
				stderr: "",
				status: 0,
			});

			expect(getContainerLogTail("qs-alist")).toBe("line1\nline2\nline3");
			expect(spawnSyncMock).toHaveBeenCalledWith(
				"docker",
				["logs", "--tail", "20", "qs-alist"],
				expect.objectContaining({ timeout: 10_000, encoding: "utf8" }),
			);
		});

		it("merges stderr when container logs primarily to stderr", () => {
			spawnSyncMock.mockReturnValueOnce({
				error: undefined,
				stdout: "",
				stderr: "err1\nerr2\n",
				status: 0,
			});

			expect(getContainerLogTail("qs-stderr")).toBe("err1\nerr2");
		});

		it("truncates the log tail to the last 2000 characters", () => {
			const long = "x".repeat(3000) + "\nlast";
			spawnSyncMock.mockReturnValueOnce({
				error: undefined,
				stdout: long,
				stderr: "",
				status: 0,
			});

			const result = getContainerLogTail("qs-long");
			expect(result?.length).toBe(2000);
			expect(result?.endsWith("last")).toBe(true);
		});

		it("returns null when docker logs throws", () => {
			spawnSyncMock.mockReturnValueOnce({
				error: new Error("daemon down"),
				stdout: "",
				stderr: "",
				status: null,
			});

			expect(getContainerLogTail("qs-broken")).toBeNull();
		});

		it("returns null when docker logs returns only whitespace", () => {
			spawnSyncMock.mockReturnValueOnce({
				error: undefined,
				stdout: "\n\n  \n",
				stderr: "",
				status: 0,
			});

			expect(getContainerLogTail("qs-empty")).toBeNull();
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

		it("classifies ENOENT / not-found errors as Docker not installed", async () => {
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
					message: expect.stringMatching(/Docker is not installed|尚未安装 Docker/),
					installHint: expect.stringContaining("get.docker.com"),
				}),
			);
		});

		it("classifies non-ENOENT errors as Docker not running / daemon unreachable", async () => {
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
					message: expect.stringMatching(/Docker is not running|Docker 未运行/),
					installHint: expect.stringContaining("get.docker.com"),
				}),
			);
		});

		it("also treats 'not found' / 'no such file' substrings as Docker not installed", async () => {
			execFileMock.mockImplementationOnce(
				(_file: string, _args: string[], _opts: unknown, cb: (error: Error | null) => void) => {
					cb(new Error("docker: not found"));
					return {};
				},
			);

			await expect(getDockerEnvironmentStatus()).resolves.toEqual(
				expect.objectContaining({
					message: expect.stringMatching(/Docker is not installed|尚未安装 Docker/),
				}),
			);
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
