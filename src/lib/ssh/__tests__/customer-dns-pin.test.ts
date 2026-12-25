/**
 * Customer-added servers are only allowed to resolve to public addresses, and
 * every connection is meant to dial the address that check vetted
 * (resolvePinnedCustomerSshHost) instead of resolving the stored hostname
 * again: otherwise a customer re-points its DNS record after the check and the
 * hub opens SSH connections to loopback / LAN / metadata addresses. Several
 * paths lost that pin because the server row they read never selected
 * `origin`, or because they dialled ssh2 directly without resolving it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  serverFindUnique: vi.fn(),
  storageFindUnique: vi.fn(),
  resolveOutboundAddresses: vi.fn(),
  connect: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    server: { findUnique: mocks.serverFindUnique },
    storageNode: { findUnique: mocks.storageFindUnique },
  },
}));

vi.mock("@/lib/security/outbound-dns", () => ({
  resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));

// Records where ssh2 was asked to connect, then fails the handshake so no
// credential or channel logic runs.
vi.mock("ssh2", () => {
  class Client {
    #handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    on(event: string, cb: (...args: unknown[]) => void) {
      const list = this.#handlers.get(event) ?? [];
      list.push(cb);
      this.#handlers.set(event, list);
      return this;
    }
    once(event: string, cb: (...args: unknown[]) => void) {
      return this.on(event, cb);
    }
    off() { return this; }
    setMaxListeners() { return this; }
    connect(config: { host?: string }) {
      mocks.connect(config);
      queueMicrotask(() => {
        for (const cb of this.#handlers.get("error") ?? []) cb(new Error("connect refused in test"));
      });
      return this;
    }
    end() {}
    destroy() {}
  }
  return { Client, utils: {} };
});

import { loadEnabledServerForSftp, loadEnabledServerForSsh } from "@/lib/ssh/server-target";
import { downloadFile } from "@/lib/ssh/sftp-service";
import { probeSshHostKey } from "@/lib/ssh/host-key";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";

const PUBLIC_IP = "93.184.216.34";

const customerServer = {
  id: "srv-1",
  teamId: "team-1",
  origin: "CUSTOMER",
  name: "customer node",
  host: "files.customer.example",
  port: 22,
  username: "ops",
  enabled: true,
  operatingSystem: "LINUX",
  connectionType: "PASSWORD",
  password: encryptServerPassword("stored-password"),
  managementMode: "DIRECT",
  agentTokenHash: null,
  hostKeySha256: "SHA256:pinned",
  sshKeyId: null,
  sshKey: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveOutboundAddresses.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
});

describe("SSH/SFTP targets keep the customer DNS pin", () => {
  it("selects the server origin so a customer host is dialled through its vetted public address", async () => {
    mocks.serverFindUnique.mockResolvedValue(customerServer);

    const target = await loadEnabledServerForSsh("srv-1", "team-1");

    const query = mocks.serverFindUnique.mock.calls[0]![0] as { select: Record<string, unknown> };
    expect(query.select.origin).toBe(true);
    expect(target.ssh.host).toBe("files.customer.example");
    expect(target.ssh.connectHost).toBe(PUBLIC_IP);
    expect(mocks.resolveOutboundAddresses).toHaveBeenCalledWith("files.customer.example", expect.anything());
  });

  it("refuses a customer host whose DNS now points at a private address", async () => {
    mocks.serverFindUnique.mockResolvedValue(customerServer);
    mocks.resolveOutboundAddresses.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);

    await expect(loadEnabledServerForSsh("srv-1", "team-1")).rejects.toThrow();
  });

  it("leaves platform servers on their stored host", async () => {
    mocks.serverFindUnique.mockResolvedValue({ ...customerServer, origin: "PLATFORM", host: "10.1.2.3" });

    const target = await loadEnabledServerForSsh("srv-1", "team-1");

    expect(target.ssh.connectHost).toBeUndefined();
    expect(mocks.resolveOutboundAddresses).not.toHaveBeenCalled();
  });

  it("marks a customer Windows OpenSSH target for pinning", async () => {
    mocks.serverFindUnique.mockResolvedValue({ ...customerServer, operatingSystem: "WINDOWS", host: "203.0.114.20" });
    mocks.storageFindUnique.mockResolvedValue({
      teamId: "team-1", driver: "SFTP", basePath: "/C:/Files", host: null, port: 22, username: "ops", hostKeySha256: "SHA256:pinned",
    });

    const target = await loadEnabledServerForSftp("srv-1", "team-1");

    expect(target.ssh.pinCustomerHost).toBe(true);
  });
});

describe("openSftpSession resolves the customer pin before ssh2 dials", () => {
  it("connects to the vetted address, not the stored hostname", async () => {
    await expect(downloadFile("srv-1", "/home/ops/file.txt", undefined, {
      host: "files.customer.example",
      port: 22,
      username: "ops",
      password: "secret",
      hostKeySha256: "SHA256:pinned",
      pinCustomerHost: true,
    })).rejects.toThrow();

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.connect.mock.calls[0]![0]).toMatchObject({ host: PUBLIC_IP });
  });

  it("does not dial at all when the hostname now resolves privately", async () => {
    mocks.resolveOutboundAddresses.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);

    await expect(downloadFile("srv-1", "/home/ops/file.txt", undefined, {
      host: "files.customer.example",
      port: 22,
      username: "ops",
      password: "secret",
      hostKeySha256: "SHA256:pinned",
      pinCustomerHost: true,
    })).rejects.toThrow();

    expect(mocks.connect).not.toHaveBeenCalled();
  });
});

describe("host-key probe keeps the customer pin", () => {
  it("probes the vetted address when the caller pinned a customer host", async () => {
    await expect(probeSshHostKey({
      host: "files.customer.example",
      port: 22,
      username: "ops",
      password: "secret",
      pinCustomerHost: true,
    })).rejects.toThrow();

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.connect.mock.calls[0]![0]).toMatchObject({ host: PUBLIC_IP });
  });

  it("keeps an already resolved connect address", async () => {
    await expect(probeSshHostKey({
      host: "files.customer.example",
      connectHost: PUBLIC_IP,
      port: 22,
      username: "ops",
      password: "secret",
    })).rejects.toThrow();

    expect(mocks.resolveOutboundAddresses).not.toHaveBeenCalled();
    expect(mocks.connect.mock.calls[0]![0]).toMatchObject({ host: PUBLIC_IP });
  });
});
