// @vitest-environment node
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { checkRestoredServices } from "../lib/check-restored-services.mjs";

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")(
  "requires web readiness and fresh heartbeats from the restored installation", async () => {
    assertDisposableTestDatabase();
    const worker = { instanceId: "restored-instance", workerId: "backup", label: "Backup", jobType: "backup.create" };
    const row = await prisma.workerRuntime.create({ data: { ...worker, lastHeartbeatAt: new Date(0) } });
    let overall = "healthy";
    const web = createServer((_request, response) => response.end(JSON.stringify({ summary: { overall } })));
    web.listen(0, "127.0.0.1");
    await once(web, "listening");
    try {
      const port = (web.address() as { port: number }).port;
      const env = { DATABASE_URL: process.env.DATABASE_URL, NEXT_HOST: "0.0.0.0", NEXT_PORT: String(port), SSH_WS_PORT: String(port) };
      await expect(checkRestoredServices(env, { timeoutMs: 0 })).rejects.toThrow("Not ready: database / worker heartbeat");
      overall = "critical";
      await expect(checkRestoredServices(env, { timeoutMs: 0 })).rejects.toThrow("web status");
      overall = "warning";
      const checking = checkRestoredServices(env, { timeoutMs: 4_000, intervalMs: 50 });
      await new Promise(resolve => setTimeout(resolve, 75));
      await prisma.workerRuntime.update({ where: { id: row.id }, data: { lastHeartbeatAt: new Date() } });
      await expect(checking).resolves.toBeUndefined();
    } finally {
      web.closeAllConnections();
      web.close();
      await prisma.workerRuntime.delete({ where: { id: row.id } });
    }
  },
);
