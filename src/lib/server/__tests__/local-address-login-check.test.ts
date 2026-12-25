import { beforeEach, describe, expect, it, vi } from "vitest";

const ssh = vi.hoisted(() => ({ buildSshParamsFromServer: vi.fn(async (server: object) => server), execRemoteCommand: vi.fn() }));
vi.mock("@/lib/ssh/client", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/ssh/client")>()), ...ssh }));

import { verifyServerSshConnectivity } from "../service-internals";

const profile = (host: string) => ({ host, port: 22, username: "root" }) as never;

describe("the login check of a server at a local address", () => {
  beforeEach(() => vi.clearAllMocks());

  // The hub's own machine was saved with a wrong password and the page said that the login had been verified.
  it.each(["127.0.0.1", "localhost", "::1", "192.0.2.4"])("refuses a wrong password at %s", async (host) => {
    ssh.execRemoteCommand.mockRejectedValueOnce(new Error("All configured authentication methods failed"));
    await expect(verifyServerSshConnectivity(profile(host), profile(host))).rejects.toThrow(/SSH 登录被拒绝/);
  });

  it("accepts one that lets the platform in", async () => {
    ssh.execRemoteCommand.mockResolvedValueOnce({ exitCode: 0, stdout: "vcontrolhub-ssh-ready", stderr: "" });
    await expect(verifyServerSshConnectivity(profile("127.0.0.1"), profile("127.0.0.1"))).resolves.toBeUndefined();
  });
});
