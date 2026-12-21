// @vitest-environment node
import { once } from "node:events";
import { Client, Server } from "ssh2";
import { describe, expect, it } from "vitest";

import { generateEd25519KeyPair } from "@/test/helpers/ssh-keygen";

import { isHostKeyRejection, isSshAuthenticationFailure, sshFailureKind } from "../host-key-error";

describe("isSshAuthenticationFailure", () => {
  it("goes by ssh2's authentication level, not by the wording", () => {
    class ClientError extends Error {
      constructor(readonly level: string, message: string) { super(message); }
    }
    expect(isSshAuthenticationFailure(new ClientError("client-authentication", "Rejected"))).toBe(true);
    expect(isSshAuthenticationFailure(new ClientError("client-socket", "Authentication failed"))).toBe(false);
    // Without the level the error did not come from ssh2's login, however it reads.
    expect(isSshAuthenticationFailure(new Error("All configured authentication methods failed"))).toBe(false);
    expect(isSshAuthenticationFailure(new Error("connect ECONNRESET"))).toBe(false);
  });

  it("recognises what ssh2 actually reports when the server refuses the login", async () => {
    const server = new Server({ hostKeys: [generateEd25519KeyPair().private] }, (connection) => {
      connection.on("error", () => undefined);
      connection.on("authentication", (context) => context.reject());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const client = new Client();
    try {
      const refusal = await new Promise<Error>((resolve) => {
        client.once("error", resolve);
        client.connect({ host: "127.0.0.1", port, username: "u", password: "p", hostVerifier: () => true, readyTimeout: 5_000 });
      });
      expect(isSshAuthenticationFailure(refusal)).toBe(true);
    } finally {
      client.end();
      server.close();
    }
  });
});

describe("isHostKeyRejection", () => {
  it("recognises what ssh2 actually reports when the host key verifier refuses the server", async () => {
    // Real handshake against a real ssh2 server: the wording is ssh2's, not ours, and has to be matched as is.
    // The client walks away mid key exchange; the server side reports that as an error of its own.
    // ssh2's own generator spoils about one ed25519 pair in 256; the helper keeps only pairs that parse back.
    const server = new Server({ hostKeys: [generateEd25519KeyPair().private] }, (connection) => {
      connection.on("error", () => undefined);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const client = new Client();
    try {
      const refusal = await new Promise<Error>((resolve) => {
        client.once("error", resolve);
        client.connect({ host: "127.0.0.1", port, username: "u", password: "p", hostVerifier: () => false, readyTimeout: 5_000 });
      });
      expect(refusal.message).toMatch(/host denied/i);
      expect(isHostKeyRejection(refusal)).toBe(true);
    } finally {
      client.end();
      server.close();
    }
  });

  it("keeps the older wordings, and does not mistake other failures for a refused key", () => {
    expect(isHostKeyRejection(new Error("(Handshake failed) Host key verification failed"))).toBe(true);
    expect(isHostKeyRejection("host verifier rejected")).toBe(true);
    expect(isHostKeyRejection(new Error("All configured authentication methods failed"))).toBe(false);
    expect(isHostKeyRejection(new Error("connect ECONNREFUSED 127.0.0.1:22"))).toBe(false);
  });
});

describe("sshFailureKind", () => {
  it.each([
    ["Timed out while waiting for handshake", "timeout"],
    ["[source] SSH handshake timed out after 15000 ms", "timeout"],
    ["connect ETIMEDOUT 10.0.0.5:22", "timeout"],
    ["connect ECONNREFUSED 127.0.0.1:22", "unreachable"],
    ["getaddrinfo ENOTFOUND files.example.invalid", "unreachable"],
    ["connect EHOSTUNREACH 10.0.0.9:22", "unreachable"],
    ["Host denied (verification failed)", "host_key"],
    ["All configured authentication methods failed", "authentication"],
    ["No SSH key or password", "authentication"],
  ] as const)("reads the stored message %j as %s", (message, kind) => {
    expect(sshFailureKind(message)).toBe(kind);
  });

  it("leaves any other text alone: it may already be a sentence for a person", () => {
    expect(sshFailureKind("No such file")).toBeNull();
    expect(sshFailureKind("本地存储根目录不是文件夹")).toBeNull();
  });
});
