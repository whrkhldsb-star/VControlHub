import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

type AgentRoute = {
  path: string;
  post: (request: Request) => Promise<Response>;
  observe: (body: string, reply: string, status: number, receivedAt: number) => "disconnect" | void;
};

function spawnAgent(binary: string, dir: string) {
  const child = spawn(binary, ["-config", join(dir, "config.json")], {
    env: {
      ...process.env, SSL_CERT_FILE: join(dir, "cert.pem"),
      ...(process.platform === "win32" && { GODEBUG: [process.env.GODEBUG, "x509sslcertoverrideplatform=1"].filter(Boolean).join(",") }),
    },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
  child.once("error", error => { stderr = error.message; });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  return { child, closed, diagnostics: () => stderr };
}

/** Both channels use the real route and database. Faults are injected only after the route has committed. */
export async function startNativeAgentHub(id: string, route: AgentRoute) {
  assertDisposableTestDatabase();
  const dir = await mkdtemp(join(tmpdir(), "vch-agent-"));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  let http: Server | undefined;
  let agent: ReturnType<typeof spawnAgent> | undefined;
  let routeError: unknown;

  async function stop() {
    agent?.child.kill();
    await agent?.closed;
    agent = undefined;
  }

  async function close() {
    await stop();
    if (http?.listening) {
      const closed = once(http, "close");
      http.close();
      http.closeAllConnections();
      await closed;
    }
    try {
      await prisma.server.deleteMany({ where: { id } });
      await prisma.team.deleteMany({ where: { id } });
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    if (routeError) throw routeError;
  }

  async function start(binary: string, config: string) {
    await stop();
    await writeFile(join(dir, "config.json"), config, { mode: 0o600 });
    const running = spawnAgent(binary, dir);
    agent = running;
    async function waitFor(description: string, ready: () => boolean | Promise<boolean>) {
      try {
        await vi.waitUntil(async () => {
          if (routeError) throw routeError;
          if (await ready()) return true;
          const exit = running.child.signalCode ?? running.child.exitCode;
          if (exit !== null || !running.child.pid) throw new Error(`Agent exited (${exit})`);
          return false;
        }, { timeout: 60_000, interval: 100 });
      } catch (cause) {
        throw new Error(`Waiting for ${description}: ${running.diagnostics()}`, { cause });
      }
    }
    return { ...running, waitFor };
  }

  try {
    if (process.platform === "win32") {
      // The unified Agent rejects a config that inherits read access for other users.
      execFileSync("icacls.exe", [dir, "/inheritance:r", "/grant:r", `${userInfo().username}:(OI)(CI)F`], { stdio: "ignore" });
    }
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert,
    ], { stdio: "ignore" });
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.server.create({
      data: {
        id, name: id, teamId: id, tags: [], host: "node.invalid", username: "operator",
        managementMode: "AGENT", agentTokenHash: "management-identity",
      },
    });
    http = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
      try {
        if (req.method !== "POST" || req.url !== route.path) throw new Error(`Unexpected Agent request: ${req.method} ${req.url}`);
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString("utf8");
        const headers = new Headers();
        for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
        const receivedAt = Date.now();
        const response = await route.post(new Request(hub + req.url, { method: req.method, headers, body }));
        const raw = await response.text();
        if (route.observe(body, raw, response.status, receivedAt) === "disconnect") {
          agent?.child.kill("SIGKILL");
          res.destroy();
          return;
        }
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(raw);
      } catch (error) {
        routeError = error;
        res.writeHead(500);
        res.end();
      }
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const hub = `https://127.0.0.1:${(http.address() as { port: number }).port}`;
    return { dir, hub, start, stop, close };
  } catch (error) {
    await close();
    throw error;
  }
}
