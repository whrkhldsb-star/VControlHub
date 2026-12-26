import { globSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runtimeAssets } from "../../deploy/runtime-assets.mjs";
import { scanSourceFile } from "../../scripts/arch/scan";

const root = path.resolve(__dirname, "../..");

async function readRootFile(file: string) {
  return readFile(path.join(root, file), "utf8");
}

describe("Docker deployment configuration", () => {
  it("ships every local module imported by the runtime scripts", async () => {
    const dockerfile = await readRootFile("Dockerfile");
    const runner = dockerfile.split(/\bAS runner\b/i)[1]!.replace(/\\\r?\n/g, " ");
    const copied = new Map<string, string>();
    for (const [, args] of runner.matchAll(/^COPY\s+(.+)$/gim)) {
      const files = args!.trim().split(/\s+/).filter(file => !file.startsWith("--"));
      const destination = files.pop()!;
      for (const source of files.flatMap((file) => globSync(file.replace(/^\/app\//, ""), { cwd: root })).map((file) => file.replaceAll("\\", "/"))) {
        if (!source.endsWith(".mjs")) continue;
        const target = destination.endsWith("/")
          ? path.posix.join(destination, path.posix.basename(source))
          : path.posix.normalize(destination);
        copied.set(target, source);
      }
    }

    const { scripts } = JSON.parse(await readRootFile("package.json"));
    const modules = new Set(copied.keys());
    expect(modules).toContain("deploy/runtime-assets.mjs");
    for (const file of runtimeAssets(scripts)) {
      if (file.endsWith(".mjs")) expect(modules).toContain(file);
      if (file.startsWith("dist/")) {
        expect(scripts["build:runtime"]).toContain("/" + path.basename(file, ".js") + ".ts ");
      }
    }
    for (const file of modules) {
      const source = await readRootFile(copied.get(file)!);
      for (const specifier of scanSourceFile(file, source).imports) {
        if (!specifier.startsWith(".") || !specifier.endsWith(".mjs")) continue;
        const dependency = path.posix.join(path.posix.dirname(file), specifier);
        expect(copied.has(dependency), `${file} imports ${dependency}`).toBe(true);
        modules.add(dependency);
      }
    }
  });

  it("runs the bundled custom server and SSH WebSocket proxy in the image", async () => {
    const dockerfile = await readRootFile("Dockerfile");
    const entrypoint = await readRootFile("docker-entrypoint.sh");

    expect(dockerfile).toContain("npm run build:runtime");
    expect(dockerfile).toContain("COPY --from=builder --chown=node:node /app/dist ./dist");
    expect(dockerfile).toContain("node deploy/runtime-assets.mjs");
    expect(dockerfile).not.toContain("chown -R node:node /app");
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).toContain('ENTRYPOINT ["./docker-entrypoint.sh"]');
    expect(dockerfile).not.toContain('CMD ["node", "server.js"]');
    expect(dockerfile).not.toContain(".next/standalone");
    expect(entrypoint).toContain("node dist/server.js");
    expect(entrypoint).toContain("node dist/ssh-ws-proxy.js");
    expect(entrypoint).toContain("node dist/worker.js");
    // Migrations run through the release migration the native installers share.
    expect(entrypoint).toContain('node scripts/release-migrate.mjs "$@"');
    for (const file of ["scripts/release-migrate.mjs", "deploy/check-upgrade-migrations.mjs"]) {
      expect(dockerfile).toContain(`/app/${file}`);
    }
    expect(entrypoint).not.toContain("wait -n");
  });

  it("ships what platform backup and restore run, with a client matching the compose database", async () => {
    const dockerfile = await readRootFile("Dockerfile");
    const compose = await readRootFile("docker-compose.yml");
    const runtimeStage = dockerfile.slice(dockerfile.indexOf("AS runner"));
    for (const file of ["scripts/backup.mjs", "scripts/restore.mjs", "scripts/lib/*.mjs"]) {
      expect(runtimeStage).toContain(`/app/${file}`);
    }
    // pg_dump refuses a newer server: the client follows the compose image.
    const serverMajor = /image: postgres:(\d+)/.exec(compose)?.[1];
    expect(serverMajor).toBeTruthy();
    expect(runtimeStage).toContain(`postgresql-client-${serverMajor}`);
  });

  it("defines container-native database, WebSocket, and healthcheck settings", async () => {
    const compose = await readRootFile("docker-compose.yml");

    expect(compose).toContain("DATABASE_URL: postgresql://");
    expect(compose).toContain("POSTGRES_PASSWORD");
    expect(compose).toContain("postgres:5432");
    expect(compose).not.toContain("localhost:5432");
    expect(compose).not.toContain("127.0.0.1:5432");
    // The SSH gateway stays loopback inside the container; /ssh rides the app
    // port via the in-process upgrade forwarder.
    expect(compose).toContain("SSH_WS_HOST: 127.0.0.1");
    expect(compose).toContain("NEXT_HOST: 0.0.0.0");
    expect(compose).toContain("SSH_WS_SECRET: ${SSH_WS_SECRET:?");
    expect(compose).toContain("AUTH_SESSION_SECRET: ${AUTH_SESSION_SECRET:?");
    expect(compose).toContain("POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?");
    expect(compose).toContain("pg_isready");
    expect(compose).toContain("/api/status");
    expect(compose).toContain("no-new-privileges:true");
    // Local docker.sock is opt-in via docker-compose.docker-socket.yml (never mounted by default).
    expect(compose).not.toContain("target: /var/run/docker.sock");
    const dockerSocketOverride = await readRootFile("docker-compose.docker-socket.yml");
    expect(dockerSocketOverride).toContain("source: ${DOCKER_SOCKET_PATH:-/var/run/docker.sock}");
    expect(dockerSocketOverride).toContain("target: /var/run/docker.sock");
    expect(dockerSocketOverride).toContain("read_only: true");
    expect(compose).toContain("${APP_BIND_HOST:-127.0.0.1}:${APP_PORT:-3000}:3000");
    // Only the app port is published; the gateway port must never be exposed.
    expect(compose).not.toContain(":3001:3001");
  });

  it("keeps file history bodies on a volume", async () => {
    // The default history directory was not mounted: a new container had the
    // history rows (database volume) but none of the bodies.
    const compose = await readRootFile("docker-compose.yml");
    expect(compose).toContain("FILE_VERSION_DIR: /app/file-versions");
    expect(compose).toContain("- app_file_versions:/app/file-versions");
    expect(compose).toMatch(/^  app_file_versions:$/m);
  });
});
