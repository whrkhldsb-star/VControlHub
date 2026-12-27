import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const run = promisify(execFile);

export async function waitForInstalledApp(origin) {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { await run(process.execPath, ["scripts/check-app-ready.mjs", `${origin}/api/status`]); return; }
    catch { /* Wait for migrations, seed and both gateways. */ }
    await delay(1_000);
  }
  throw new Error("Application did not become ready after fresh migration and seed");
}

export async function checkInstalledLogin(origin, adminPassword) {
  const login = await fetch(`${origin}/api/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ username: "admin", password: adminPassword }) });
  const cookie = login.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  if (login.status !== 303 || !cookie || login.headers.get("location")?.includes("login?")) throw new Error("Fresh installation login failed");
  const documentation = await fetch(`${origin}/api/docs/openapi`, { headers: { Cookie: cookie } });
  if (!documentation.ok) throw new Error(`Authenticated route catalogue unavailable: HTTP ${documentation.status}`);
  const specification = await documentation.json();
  if (!specification.paths?.["/servers/{id}/rdp-probe"]) throw new Error("Runtime route catalogue is missing rdp-probe");

  // A process can stay up without polling. The web process must observe a second heartbeat
  // for every registered worker from this installation's separate worker process.
  let initial;
  const deadline = Date.now() + 90_000;
  do {
    const response = await fetch(`${origin}/api/admin/workers`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(10_000) });
    if (response.status !== 503 && !response.ok) throw new Error(`Worker status unavailable: HTTP ${response.status}`);
    const { workers, healthy, totalCount } = await response.json();
    if (healthy && totalCount > 0 && workers.length === totalCount) {
      initial ??= new Map(workers.map(worker => [worker.id, Date.parse(worker.lastHeartbeatAt)]));
      if (workers.every(worker => worker.healthy && Date.parse(worker.lastHeartbeatAt) > initial.get(worker.id))) {
        console.log(`All ${totalCount} workers renewed their heartbeats`);
        return;
      }
    }
    await delay(2_000);
  } while (Date.now() < deadline);
  throw new Error("Workers did not all start and renew their heartbeats");
}
