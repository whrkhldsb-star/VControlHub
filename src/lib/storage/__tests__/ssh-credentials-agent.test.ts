/** @vitest-environment node */
import { describe, expect, it } from "vitest";
import { resolveStorageSshCredentials, resolveStorageSshPort } from "@/lib/ssh/sftp-credentials";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";

describe("Agent-only storage credentials", () => {
  it("uses the linked Agent when no password or private key remains", () => {
    expect(resolveStorageSshCredentials({
      teamId: null,
      server: { teamId: null,
        id: "srv_agent", origin: "PLATFORM", agentTokenHash: "paired",
        managementMode: "AGENT",
        host: "203.0.113.10",
        port: 22,
        username: "root",
        connectionType: "SSH_KEY",
        password: null,
        sshKey: null,
        operatingSystem: "LINUX",
        hostKeySha256: null,
      },
      host: null,
      port: null,
      username: null,
      hostKeySha256: null,
    })).toMatchObject({ agentServerId: "srv_agent", host: "203.0.113.10" });
  });

  it.each([{ host: "storage.example" }, { port: 2202 }, { username: "storage" }])("does not send a separate storage endpoint to the bound Agent (%o)", (override) => {
    const node = {
      teamId: null,
      server: { teamId: null, id: "srv", origin: "PLATFORM", agentTokenHash: "paired", managementMode: "AGENT", operatingSystem: "LINUX", host: "server.example", port: 22, username: "root", connectionType: "PASSWORD", password: null, sshKey: null, hostKeySha256: null },
      host: null, port: null, username: null, hostKeySha256: null, ...override,
    };
    expect(() => resolveStorageSshCredentials(node)).toThrow();
    expect(resolveStorageSshCredentials({ ...node, server: { ...node.server, password: encryptServerPassword("fixture") } }).agentServerId).toBeUndefined();
  });

  it("still rejects a credential-less direct node", () => {
    expect(() => resolveStorageSshCredentials({
      teamId: null,
      server: { teamId: null,
        id: "srv_direct", origin: "PLATFORM", agentTokenHash: null,
        managementMode: "DIRECT",
        host: "203.0.113.11",
        username: "root",
        connectionType: "PASSWORD",
        password: null,
        operatingSystem: "LINUX",
        port: 22,
        sshKey: null,
        hostKeySha256: null,
      },
      host: null,
      port: null,
      username: null,
      hostKeySha256: null,
    })).toThrow();
  });

  it("uses Windows OpenSSH even when the Windows management agent is enabled", () => {
    const resolved = resolveStorageSshCredentials({
      port: 22,
      username: "storage-user",
      teamId: null,
      server: { teamId: null,
        id: "srv_windows", origin: "PLATFORM", agentTokenHash: null,
        operatingSystem: "WINDOWS",
        managementMode: "AGENT",
        host: "203.0.113.12",
        port: 3389,
        username: "RdpAdmin",
        connectionType: "PASSWORD",
        password: encryptServerPassword("sftp-secret"),
        sshKey: null,
        hostKeySha256: null,
      },
      host: null,
      hostKeySha256: null,
    });
    expect(resolved).toMatchObject({ port: 22, username: "storage-user", password: "sftp-secret" });
    expect(resolved.agentServerId).toBeUndefined();
  });

  it("defaults a Windows bound storage node to SSH port 22 rather than its RDP port", () => {
    expect(resolveStorageSshPort({ server: { operatingSystem: "WINDOWS", port: 3389 }, port: null })).toBe(22);
  });
});
