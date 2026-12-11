// @vitest-environment node
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocketServer } from "ws";
import { afterEach, expect, it } from "vitest";

const servers: Server[] = [];
const gateways: WebSocketServer[] = [];
const origin = "https://console.example.test";

afterEach(async () => {
  for (const gateway of gateways.splice(0)) { for (const client of gateway.clients) client.terminate(); gateway.close(); }
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

async function start(mode: "good" | "wrong-origin" | "no-auth" | "tcp-only") {
  const server = createServer((_request, response) => { response.writeHead(204); response.end(); });
  servers.push(server);
  const gateway = new WebSocketServer({ noServer: true });
  gateways.push(gateway);
  server.on("upgrade", (request, socket, head) => {
    if (mode === "tcp-only") { socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); return; }
    if (mode !== "wrong-origin" && request.headers.origin !== origin) { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    gateway.handleUpgrade(request, socket, head, ws => {
      if (mode === "no-auth") ws.send(JSON.stringify({ type: "connected" }));
      else ws.send(JSON.stringify({ type: "error", data: "Missing authentication" }));
      ws.close();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

async function run(url: string, configuredOrigin = origin, publicOrigin?: string) {
  const child = spawn(process.execPath, ["scripts/check-ssh-gateway.mjs"], {
    cwd: process.cwd(), env: { ...process.env, SSH_GATEWAY_CHECK_URL: url, SSH_WS_ALLOWED_ORIGINS: configuredOrigin, SSH_GATEWAY_CHECK_ORIGIN: publicOrigin, SSH_GATEWAY_CHECK_WAIT_MS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const [code] = await once(child, "close");
  return { code, output };
}

it("checks actual WebSocket upgrades and both authentication boundaries without opening SSH", async () => {
  const result = await run(await start("good"));
  expect(result.code).toBe(0);
  expect(result.output).toContain("passed WebSocket routing");
});

it("accepts an origin with the casing that the gateway already normalizes", async () => {
  expect((await run(await start("good"), origin.toUpperCase())).code).toBe(0);
});

it("checks the specified public origin independently of the first listed origin and the probe URL", async () => {
  const url = await start("good");
  expect((await run(url, `http://localhost,${origin}`, origin)).code).toBe(0);
  const missing = await run(url, "http://localhost", origin);
  expect(missing.code).toBe(1);
  expect(missing.output).toContain("SSH_WS_ALLOWED_ORIGINS");
});

it("does not silently substitute the first origin for a supplied empty origin", async () => {
  const result = await run(await start("good"), origin, "  ");
  expect(result.code).toBe(1);
  expect(result.output).toContain("SSH_GATEWAY_CHECK_ORIGIN");
});

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
it.skipIf(!existsSync(bash))("passes the public URL's normalized origin from the deployment check to the gateway probe", () => {
  const dir = mkdtempSync(join(tmpdir(), "vch-deploy-probe-"));
  try {
    for (const name of ["storage", "tmp", "uploads", "downloads", "backups", "logs", "dist", "scripts"]) mkdirSync(join(dir, name));
    for (const name of ["server", "worker", "ssh-ws-proxy"]) writeFileSync(join(dir, "dist", `${name}.js`), "");
    writeFileSync(join(dir, "scripts/check-ssh-gateway.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync("probe-origin", process.env.SSH_GATEWAY_CHECK_ORIGIN);');
    writeFileSync(join(dir, ".env.runtime"), ["DATABASE_URL", "AUTH_SESSION_SECRET", "ADMIN_INITIAL_PASSWORD", "SSH_WS_SECRET", "ENCRYPTION_KEY", "STORAGE_DIRECT_ACCESS_SECRET"]
      .map(key => `${key}=${"x".repeat(32)}`).concat("SSH_WS_ALLOWED_ORIGINS=http://localhost," + origin).join("\n"));
    const result = spawnSync(bash, ["-c", 'systemctl() { return 1; }; curl() { printf 200; }; APP_DIR="$PWD" ENV_FILE="$PWD/.env.runtime" APP_USER=root CHECK_PUBLIC_URL="HTTPS://Console.Example.Test:443/console/" source "$1"',
      "check", resolve("deploy/check.sh").replaceAll("\\", "/")], { cwd: dir, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(join(dir, "probe-origin"), "utf8")).toBe(origin);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.each(["wrong-origin", "no-auth", "tcp-only"] as const)("rejects a listening but broken %s gateway", async mode => {
  const result = await run(await start(mode));
  expect(result.code).toBe(1);
  expect(result.output).not.toContain("passed WebSocket routing");
});
