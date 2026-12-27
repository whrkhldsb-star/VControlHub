import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const run = promisify(execFile);

export async function waitForInstalledApp(origin) {
  let ready = false;
  for (let attempt = 0; attempt < 150; attempt++) {
    try { await run(process.execPath, ["scripts/check-app-ready.mjs", `${origin}/api/status`]); ready = true; break; }
    catch { /* Wait for migrations, seed and both gateways. */ }
    await delay(1_000);
  }
  if (!ready) throw new Error("Container did not become ready after fresh migration and seed");
}

export async function checkInstalledLogin(origin, adminPassword) {
  const login = await fetch(`${origin}/api/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ username: "admin", password: adminPassword }) });
  const cookie = login.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  if (login.status !== 303 || !cookie || login.headers.get("location")?.includes("login?")) throw new Error("Fresh container login failed");
  const documentation = await fetch(`${origin}/api/docs/openapi`, { headers: { Cookie: cookie } });
  if (!documentation.ok) throw new Error(`Authenticated route catalogue unavailable: HTTP ${documentation.status}`);
  const specification = await documentation.json();
  if (!specification.paths?.["/servers/{id}/rdp-probe"]) throw new Error("Runtime route catalogue is missing rdp-probe");
}
