import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";
import { parseTcpPort } from "@/lib/runtime/listen-port";

export const logger = createLogger("ssh-ws-proxy");

export function loadSshWsRuntimeEnv(cwd = process.cwd()) {
  if (process.env.VCONTROLHUB_RUNTIME_ENV_LOADED === "true") {
    const required = ["DATABASE_URL", "AUTH_SESSION_SECRET", "ENCRYPTION_KEY", "SSH_WS_SECRET"];
    const missing = required.filter((key) => !process.env[key]?.trim());
    if (missing.length) throw new Error(`Injected gateway environment is incomplete: ${missing.join(", ")}`);
    return;
  }
  for (const filename of [".env.runtime", ".env.local", ".env"]) {
    const filePath = resolve(cwd, filename);
    if (!existsSync(filePath)) continue;

    for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (!key || process.env[key] !== undefined) continue;
      process.env[key] = rawValue!.trim().replace(/^['\"]|['\"]$/g, "");
    }
  }
}

export function resolveSshWsListenConfig(env: Partial<NodeJS.ProcessEnv> = process.env) {
  const host = env.SSH_WS_HOST?.trim() || "127.0.0.1";
  const port = parseTcpPort(env.SSH_WS_PORT, 3001, "SSH_WS_PORT");

  return { host, port };
}

export function requireSshWsSecret(env: Partial<NodeJS.ProcessEnv> = process.env): string | undefined {
  // Trimmed exactly as config.ssh.wsSecret is, which the web tier signs handshakes and forwarded peers with.
  const secret = env.SSH_WS_SECRET?.trim() || undefined;
  const nodeEnv = env.NODE_ENV?.trim() || "development";

  if (!secret) {
    if (nodeEnv === "production") {
      throw new Error("SSH_WS_SECRET must be set in production");
    }
    logger.warn(
      "⚠ SSH_WS_SECRET is not set — skipping WS secret validation (development only). " +
      "Set SSH_WS_SECRET before deploying to production.",
    );
  }

  return secret;
}

// Read environment-backed settings only after the gateway environment is loaded.
loadSshWsRuntimeEnv();
process.env.DB_POOL_SIZE = String(config.db.gatewayPoolSize);
export const { host: HOST, port: PORT } = resolveSshWsListenConfig();
export const SSH_WS_SECRET = requireSshWsSecret();
export const SSH_DETACH_TTL_MS = Math.max(0, config.ssh.wsDetachTtlMs);
