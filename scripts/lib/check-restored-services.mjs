/** Read-only readiness checks, run after the operator brings the installation back online. */
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { appReady } from "../check-app-ready.mjs";
import { applicationSchema, resolveComposeDatabaseUrl } from "./backup-common.mjs";
import { loadEnvFile, loadRuntimeEnv } from "./restore-environment.mjs";

function localHost(value) {
  const host = value?.trim();
  if (!host || host === "0.0.0.0") return "127.0.0.1";
  return host === "::" ? "::1" : host;
}

function gatewayListening(host, port) {
  return new Promise(resolve => {
    const socket = createConnection({ host, port });
    const finish = ready => { socket.destroy(); resolve(ready); };
    socket.setTimeout(3_000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function workerReady(pool, schema, since) {
  // Old RUNNING rows arrive with the restored dump. A live instance must renew
  // every registered worker after the check starts, including the backup queue.
  const result = await pool.query(`
    SELECT 1 FROM "${schema.replaceAll('"', '""')}".worker_runtimes
    GROUP BY "instanceId"
    HAVING bool_or("workerId" = 'backup') AND bool_and(status = 'RUNNING'
      AND "lastHeartbeatAt" > $1::timestamp AND "lastHeartbeatAt" <= $2::timestamp)
    LIMIT 1`, [since.toISOString(), new Date().toISOString()]);
  return result.rowCount === 1;
}

export async function checkRestoredServices(env, { timeoutMs = 90_000, intervalMs = 1_000 } = {}) {
  const started = new Date();
  const deadline = started.getTime() + timeoutMs;
  const host = localHost(env.NEXT_HOST);
  const origin = `http://${host.includes(":") ? "[" + host + "]" : host}:${env.NEXT_PORT || env.PORT || 3000}`;
  const gateway = localHost(env.SSH_WS_HOST);
  const schema = applicationSchema(env);
  const connectionString = resolveComposeDatabaseUrl(env);
  if (!connectionString) throw new Error("Database connection is missing");
  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 3_000, query_timeout: 3_000 });
  // An idle connection can close while PostgreSQL is coming back. The next probe reconnects.
  pool.on("error", () => {});
  try {
    for (;;) {
      const results = await Promise.allSettled([
        appReady(origin + "/api/status"),
        gatewayListening(gateway, Number(env.SSH_WS_PORT || 3001)),
        workerReady(pool, schema, started),
      ]);
      const failed = ["web status", "SSH gateway listener", "database / worker heartbeat"]
        .filter((_, index) => results[index].status !== "fulfilled" || !results[index].value);
      if (!failed.length) return;
      if (Date.now() >= deadline) throw new Error("Not ready: " + failed.join(", "));
      await delay(intervalMs);
    }
  } finally {
    await pool.end();
  }
}

async function main() {
  const root = process.cwd();
  const installed = await loadEnvFile(root);
  const runtime = await loadRuntimeEnv(root);
  await checkRestoredServices({ ...process.env, ...installed, ...runtime });
  console.log("[restore] Web status, SSH gateway listener and database worker heartbeats verified.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const reason = error.message?.startsWith("Not ready: ") ? error.message : "Could not load the installation or check the restored services.";
    console.error("[restore] " + reason);
    process.exitCode = 1;
  });
}
