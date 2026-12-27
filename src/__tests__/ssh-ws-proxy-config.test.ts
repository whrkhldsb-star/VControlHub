import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { buildTerminalSshConfig, loadSshWsRuntimeEnv, parseSshWsRequestPath, resolveSshWsListenConfig, wsHeartbeatToleranceMs } from "../ssh-ws-proxy";

vi.mock("@/lib/db", () => import("@/test/empty-settings-db"));

describe("parseSshWsRequestPath", () => {
  it("extracts the pathname of ordinary requests", () => {
    expect(parseSshWsRequestPath("/rdp")).toBe("/rdp");
    expect(parseSshWsRequestPath("/ssh?serverId=a&handshake=b")).toBe("/ssh");
    expect(parseSshWsRequestPath(undefined)).toBe("/");
  });

  it("answers null instead of throwing for hostile request targets", () => {
    // These make the WHATWG URL constructor throw; an uncaught throw in a
    // request listener would crash the whole proxy (regression: a single
    // unauthenticated malformed packet took down the container).
    expect(parseSshWsRequestPath("http://exa mple.com/")).toBeNull();
    expect(parseSshWsRequestPath("//x y")).toBeNull();
    expect(() => parseSshWsRequestPath("http://exa mple.com/")).not.toThrow();
  });
});

describe("resolveSshWsListenConfig", () => {
  it("defaults to loopback host and port 3001", () => {
    expect(resolveSshWsListenConfig({})).toEqual({ host: "127.0.0.1", port: 3001 });
  });

  it("honors portable host and port environment overrides", () => {
    expect(resolveSshWsListenConfig({ SSH_WS_HOST: "0.0.0.0", SSH_WS_PORT: "3101" })).toEqual({
      host: "0.0.0.0",
      port: 3101,
    });
  });

  it("rejects invalid port values clearly", () => {
    expect(() => resolveSshWsListenConfig({ SSH_WS_PORT: "not-a-port" })).toThrow("SSH_WS_PORT must be a valid TCP port");
    expect(() => resolveSshWsListenConfig({ SSH_WS_PORT: "3001garbage" })).toThrow("SSH_WS_PORT must be a valid TCP port");
    expect(() => resolveSshWsListenConfig({ SSH_WS_PORT: "70000" })).toThrow("SSH_WS_PORT must be a valid TCP port");
  });

  it("loads SSH runtime env files when the process starts with a minimal environment", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ssh-ws-env-"));
    const previousSecret = process.env.SSH_WS_SECRET;
    const previousOrigins = process.env.SSH_WS_ALLOWED_ORIGINS;

    delete process.env.SSH_WS_SECRET;
    delete process.env.SSH_WS_ALLOWED_ORIGINS;

    try {
      await writeFile(
        path.join(tempDir, ".env.runtime"),
        'SSH_WS_SECRET="runtime-secret"\nSSH_WS_ALLOWED_ORIGINS="https://ci.example.test,http://localhost:3000"\n',
      );
      loadSshWsRuntimeEnv(tempDir);

      expect(process.env.SSH_WS_SECRET).toBe("runtime-secret");
      expect(process.env.SSH_WS_ALLOWED_ORIGINS).toContain("ci.example.test");
    } finally {
      await rm(tempDir, { force: true, recursive: true });
      if (previousSecret === undefined) delete process.env.SSH_WS_SECRET;
      else process.env.SSH_WS_SECRET = previousSecret;
      if (previousOrigins === undefined) delete process.env.SSH_WS_ALLOWED_ORIGINS;
      else process.env.SSH_WS_ALLOWED_ORIGINS = previousOrigins;
    }
  });

  it("starts with systemd-injected secrets without opening inaccessible env files", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ssh-ws-injected-env-"));
    try {
      // A directory at the env-file path makes any attempted read fail even
      // when the test runner is root. systemd hides this path in production.
      await mkdir(path.join(tempDir, ".env.runtime"));
      vi.stubEnv("VCONTROLHUB_RUNTIME_ENV_LOADED", "true");
      vi.stubEnv("DATABASE_URL", "postgresql://injected.example.test/app");
      vi.stubEnv("AUTH_SESSION_SECRET", "injected-session-secret");
      vi.stubEnv("ENCRYPTION_KEY", "injected-encryption-key");
      vi.stubEnv("SSH_WS_SECRET", "injected-websocket-secret");
      expect(() => loadSshWsRuntimeEnv(tempDir)).not.toThrow();
      expect(process.env.SSH_WS_SECRET).toBe("injected-websocket-secret");
    } finally {
      vi.unstubAllEnvs();
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("rejects incomplete injected configuration without exposing secret values", () => {
    try {
      vi.stubEnv("VCONTROLHUB_RUNTIME_ENV_LOADED", "true");
      vi.stubEnv("DATABASE_URL", "postgresql://injected.example.test/app");
      vi.stubEnv("AUTH_SESSION_SECRET", "must-not-appear-in-error");
      vi.stubEnv("ENCRYPTION_KEY", "");
      vi.stubEnv("SSH_WS_SECRET", " ");
      expect(() => loadSshWsRuntimeEnv()).toThrow(
        "Injected gateway environment is incomplete: ENCRYPTION_KEY, SSH_WS_SECRET",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("buildTerminalSshConfig", () => {
  it("keeps an idle SSH session alive with the keepalive interval and count the runtime settings give", () => {
    const config = buildTerminalSshConfig(
      { teamId: "team", host: "ssh.example", port: 22, username: "ops", connectionType: "PASSWORD", hostKeySha256: "SHA256:pin", password: "secret", privateKey: undefined, passphrase: undefined },
      { sshKeepaliveIntervalMs: 15_000, sshKeepaliveCountMax: 8 },
    );
    expect(config).toMatchObject({ keepaliveInterval: 15_000, keepaliveCountMax: 8, host: "ssh.example", username: "ops", password: "secret" });
  });
});

describe("wsHeartbeatToleranceMs", () => {
  it("tolerates several missed pongs before treating a terminal socket as dead", () => {
    expect(wsHeartbeatToleranceMs(25_000)).toBe(120_000);
    expect(wsHeartbeatToleranceMs(60_000)).toBe(240_000);
  });
});
