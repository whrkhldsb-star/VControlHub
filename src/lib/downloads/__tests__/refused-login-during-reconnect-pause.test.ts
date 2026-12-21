// @vitest-environment node
import { once } from "node:events";
import { Server } from "ssh2";
import { expect, it, vi } from "vitest";

import { generateEd25519KeyPair } from "@/test/helpers/ssh-keygen";

vi.mock("@/lib/db", () => ({ prisma: {} }));

const { closeSshPool, execRemoteCommand } = await import("@/lib/ssh/client");
const { getPublicDownloadError } = await import("../helpers");

it("tells a download its login was refused while the SSH pool pauses after that refusal", async () => {
  let connections = 0;
  const server = new Server({ hostKeys: [generateEd25519KeyPair().private] }, (connection) => {
    connections += 1;
    connection.on("error", () => undefined);
    connection.on("authentication", (context) => context.reject());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const target = { host: "127.0.0.1", port, username: "ops", password: "refused", enforceHostKeyPin: false, command: "true" };
  try {
    const refused = await execRemoteCommand(target).catch((error: unknown) => error);
    const paused = await execRemoteCommand(target).catch((error: unknown) => error);
    // The second dial never reached the server: the pool answered it from the refusal it is waiting out.
    expect(connections).toBe(1);
    expect(paused).not.toBe(refused);
    for (const checkingTarget of [false, true]) {
      expect(getPublicDownloadError(paused, checkingTarget)).toBe(getPublicDownloadError(refused, checkingTarget));
    }
    expect(getPublicDownloadError(refused)).not.toBe(getPublicDownloadError(new Error("refused")));
  } finally {
    await closeSshPool();
    server.close();
  }
});
