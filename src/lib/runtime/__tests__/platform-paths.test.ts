import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";

import {
  IS_WINDOWS,
  defaultDataRoot,
  dockerEngineEndpoint,
  dockerEngineSocketPath,
  hubHostDockerSocketMount,
  relayTempDir,
  runtimeHomeRoot,
  runtimeTempRoot,
  tempRoot,
} from "@/lib/runtime/platform-paths";

describe("platform-paths", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("uses the running process's home and temp directories for native paths", () => {
    expect(runtimeHomeRoot()).toBe(os.homedir());
    expect(runtimeTempRoot()).toBe(os.tmpdir());
    expect(tempRoot()).toBe(IS_WINDOWS ? os.tmpdir() : "/tmp");
  });

  describe("relayTempDir", () => {
    it("keeps the historical /tmp layout on POSIX without ARIA2_RPC_DIR", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      vi.stubEnv("ARIA2_RPC_DIR", "");
      expect(relayTempDir("job_1")).toBe("/tmp/app-relay-job_1");
    });

    it("lives under ARIA2_RPC_DIR when it is set, because the daemon and the worker have separate /tmp", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      vi.stubEnv("ARIA2_RPC_DIR", "/var/lib/vcontrolhub/aria2");
      // path.join keeps the assertion independent of the host's separator (the Windows CI job runs this too).
      expect(relayTempDir("job_1")).toBe(path.join("/var/lib/vcontrolhub/aria2", "relay", "app-relay-job_1"));
    });

    it("uses the OS temp dir on Windows", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      vi.stubEnv("ARIA2_RPC_DIR", "");
      // os.tmpdir() is the host's own temp dir, so assert the join rather
      // than separator properties that only hold on a real Windows host.
      expect(relayTempDir("job_1")).toBe(path.join(os.tmpdir(), "app-relay-job_1"));
    });
  });

  describe("defaultDataRoot", () => {
    it("keeps /var/lib/vcontrolhub on POSIX", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      expect(defaultDataRoot()).toBe("/var/lib/vcontrolhub");
    });

    it.each([
      ["D:\\Data", "D:\\Users", "D:\\Data"],
      [undefined, "D:\\Users", "D:\\Users"],
      [undefined, undefined, "C:\\ProgramData"],
    ])("uses machine-wide Windows data with PROGRAMDATA=%s, ALLUSERSPROFILE=%s", (programData, allUsers, expected) => {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      vi.stubEnv("PROGRAMDATA", programData);
      vi.stubEnv("ALLUSERSPROFILE", allUsers);
      expect(defaultDataRoot()).toBe(path.join(expected, "VControlHub"));
    });
  });

  describe("dockerEngineEndpoint", () => {
    afterEach(() => {
      delete process.env.DOCKER_HOST;
    });

    it("defaults to the unix socket on POSIX", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      expect(dockerEngineEndpoint()).toEqual({
        kind: "socket",
        socketPath: "/var/run/docker.sock",
      });
    });

    it("defaults to the Docker Desktop named pipe on Windows", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      expect(dockerEngineEndpoint()).toEqual({
        kind: "socket",
        socketPath: "\\\\.\\pipe\\docker_engine",
      });
    });

    it("honours DOCKER_HOST unix://, npipe:// and tcp:// forms", () => {
      process.env.DOCKER_HOST = "unix:///run/user/1000/docker.sock";
      expect(dockerEngineEndpoint()).toEqual({ kind: "socket", socketPath: "/run/user/1000/docker.sock" });
      expect(hubHostDockerSocketMount()).toBe("/run/user/1000/docker.sock");

      process.env.DOCKER_HOST = "npipe:////./pipe/docker_engine";
      expect(dockerEngineEndpoint()).toEqual({ kind: "socket", socketPath: "\\\\.\\pipe\\docker_engine" });

      process.env.DOCKER_HOST = "tcp://127.0.0.1:2375";
      expect(dockerEngineEndpoint()).toEqual({ kind: "tcp", host: "127.0.0.1", port: 2375 });

      process.env.DOCKER_HOST = "tcp://docker.internal";
      expect(dockerEngineEndpoint()).toEqual({ kind: "tcp", host: "docker.internal", port: 2375 });
    });

    it("falls back to the platform default on a malformed tcp:// host", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      process.env.DOCKER_HOST = "tcp://[bad";
      expect(dockerEngineEndpoint()).toEqual({ kind: "socket", socketPath: "/var/run/docker.sock" });
    });
  });

  describe("dockerEngineSocketPath", () => {
    it("renders tcp endpoints as a URL", () => {
      process.env.DOCKER_HOST = "tcp://127.0.0.1:2375";
      expect(dockerEngineSocketPath()).toBe("tcp://127.0.0.1:2375");
      delete process.env.DOCKER_HOST;
    });
  });

  it("IS_WINDOWS reflects the real platform when nothing is mocked", () => {
    expect(IS_WINDOWS).toBe(process.platform === "win32");
  });
});
