// @vitest-environment node
import { once } from "node:events";
import { Client, Server } from "ssh2";
import { describe, expect, it } from "vitest";

import { generateEd25519KeyPair } from "@/test/helpers/ssh-keygen";

import { isHostKeyRejection, isSshAuthenticationFailure } from "../host-key-error";

it("uses ssh2's authentication level even if the driver changes its wording", () => {
  class ClientError extends Error {
    constructor(readonly level: string, message: string) { super(message); }
  }
  expect(isSshAuthenticationFailure(new ClientError("client-authentication", "Rejected"))).toBe(true);
  expect(isSshAuthenticationFailure(new ClientError("client-socket", "Authentication failed"))).toBe(false);
  expect(isSshAuthenticationFailure(new Error("All configured authentication methods failed"))).toBe(true);
  expect(isSshAuthenticationFailure(new Error("No SSH key or password"))).toBe(true);
  expect(isSshAuthenticationFailure(new Error("connect ECONNRESET"))).toBe(false);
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
