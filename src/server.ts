/**
 * Custom server entry point — wraps Next.js with WebSocket notification support.
 *
 * Production: uses next({ dev: false }) directly (not standalone).
 *   This gives us full control of the HTTP server instance to attach
 *   WebSocket handlers. The standalone output (.next/standalone/server.js)
 *   does not expose its server instance, making WS hooking impossible.
 *
 * Development: uses next({ dev: true }).
 *
 * Usage:  npx tsx src/server.ts
 *   (requires full node_modules — do NOT use .next/standalone/server.js)
 *
 * Worker startup: production runs `dist/worker.js` as a separate service and
 * disables workers here. Development can still start them through the Next.js
 * instrumentation hook for a single-command local environment.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import next from "next";

import { isWebDavRequestTarget, stripWebDavTrailingSlash, WEBDAV_OVERRIDE_METHODS } from "@/lib/webdav/request-rewrite";
import { closeWebSocketServer, setupWebSocketServer } from "@/lib/ws/notification-ws";
import { forwardSshUpgrade } from "@/lib/ws/ssh-upgrade-forwarder";
import { keepAnswerBehindCloudflare } from "@/lib/http/answered-status";
import { stampPeerAddress } from "@/lib/http/peer-address";
import { markPeerAddressStamping } from "@/lib/rate-limit/peer-address";
import { createLogger, sanitizedRequestPath } from "@/lib/logging";
import { parseTcpPort } from "@/lib/runtime/listen-port";
import { beginWebDrain, getWebDrainSignal } from "@/lib/runtime/web-drain";
import { settleAuditRecords } from "@/lib/auth/audit-backlog";
import { disconnectInitializedPrisma } from "@/lib/db";
import { closeLockPools } from "@/lib/db/lock-pools";

const logger = createLogger("server");

process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled rejection:", reason);
});
process.on("uncaughtException", (err) => {
  // Request-abort noise: Playwright (especially WebKit) and some clients drop
  // the connection mid-response after `domcontentloaded`. Next.js throws an
  // `Error: aborted` (and sometimes `ECONNRESET` / `ERR_STREAM_PREMATURE_CLOSE`)
  // up the stack. These are expected client-disconnect signals, not process
  // crashes — exiting on them killed our custom server mid-E2E-suite and was
  // the root cause of the long-standing "connection refused" WebKit failures.
  // Log and continue; genuine crashes will still surface via repeated logs.
  const code = (err as NodeJS.ErrnoException).code;
  const msg = err?.message ?? "";
  if (
    msg === "aborted" ||
    code === "ECONNRESET" ||
    code === "ERR_STREAM_PREMATURE_CLOSE" ||
    code === "EPIPE"
  ) {
    logger.warn("Ignored client-disconnect error", { message: msg, code });
    return;
  }
  logger.error("Uncaught exception:", err);
  process.exit(1);
});

const dev = process.env.NODE_ENV !== "production";
// Bind to loopback by default in production; containers can set NEXT_HOST=0.0.0.0.
const hostname = process.env.NEXT_HOST?.trim() || (dev ? "0.0.0.0" : "127.0.0.1");
const port = parseTcpPort(process.env.PORT, 3000, "PORT");

async function main() {
  const app = next({ dev, hostname, port });
  const handle = app.getRequestHandler();

  await app.prepare();

  // Next's own upgrade handler (dev HMR websocket). Passed to the WS layer so
  // upgrades this server does not own (`/_next/webpack-hmr` in dev) reach
  // Next instead of being destroyed.
  // Must be read after prepare(): NextCustomServer throws
  // "prepare() must be called before performing this operation" otherwise,
  // which made the production server exit(1) before it ever bound a port.
  const nextUpgrade = app.getUpgradeHandler();

  // Rate limits key on the connection's address when no proxy is trusted: stamp it on every request.
  markPeerAddressStamping();
  const server = createServer(async (req, res) => {
    if (getWebDrainSignal().aborted) { res.writeHead(503, { Connection: "close" }).end(); return; }
    stampPeerAddress(req);
    keepAnswerBehindCloudflare(req, res);
    const method = (req.method ?? "GET").toUpperCase();
    if (isWebDavRequestTarget(req.url)) {
      // Collections are addressed with a trailing slash, which Next would
      // answer with a 308 no WebDAV client follows.
      req.url = stripWebDavTrailingSlash(req.url ?? "");
      // Next.js App Router only dispatches standard HTTP methods. Map WebDAV
      // verbs to POST + X-HTTP-Method-Override so /api/webdav/* can handle them.
      if (WEBDAV_OVERRIDE_METHODS.has(method)) {
        req.headers["x-http-method-override"] = method;
        req.method = "POST";
      }
    }
    const target = req.url ?? "";
    const incoming = req.headers["x-request-id"];
    const requestId = typeof incoming === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(incoming) ? incoming : randomUUID();
    req.headers["x-request-id"] = requestId;
    // A rejection inside Next's handler is otherwise only logged (the
    // unhandledRejection handler is log-only) and the socket is left
    // dangling until the client times out — destroy it so the connection
    // resolves instead of hanging.
    await handle(req, res).catch((error) => {
      const cause = error instanceof Error ? error : new Error(String(error));
      logger.error("Next request handler rejected", cause, { path: sanitizedRequestPath(target), method, requestId });
      if (!res.destroyed) res.destroy();
    });
  });

  // Upgrade requests skip the request handler above; stamp them first too.
  server.prependListener("upgrade", (req) => stampPeerAddress(req));

  // Attach WebSocket notification server (handles /ws upgrade, forwards the
  // rest — e.g. the dev HMR websocket — to Next's upgrade handler).
  setupWebSocketServer(server, {
    onForeignUpgrade: (req, socket, head) => {
      // `/ssh` terminal and `/rdp` desktop upgrades belong to the
      // standalone gateway (3001). Pipe them through so compose deployments
      // without a reverse proxy get working terminals and desktops;
      // systemd+Caddy deployments keep routing these paths at the proxy.
      if (forwardSshUpgrade(req, socket, head)) return;
      Promise.resolve(nextUpgrade(req, socket, head)).catch(() => {
        if (!socket.destroyed) socket.destroy();
      });
    },
  });

  server.listen(port, hostname, () => {
    logger.info(`Next.js (${dev ? "dev" : "prod"}) + WS listening on http://${hostname}:${port}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("HTTP server shutdown started", { signal });
    let timedOut = false;
    const forceTimer = setTimeout(() => {
      timedOut = true;
      logger.warn("HTTP server graceful shutdown timed out; closing remaining connections");
      server.closeAllConnections();
      process.exit(0);
    }, 15_000);
    forceTimer.unref();
    // Refuse new forwards and release long-lived streams and gateway tunnels before waiting for HTTP close.
    // HTTP and embedded workers drain concurrently. Both can still write audit records and use the database.
    const drained = beginWebDrain().catch((error: unknown) => logger.error("Embedded worker shutdown failed", error));
    server.close(async (error) => {
      if (timedOut) return;
      let exitCode = 0;
      try {
        await drained;
        if (error) throw error;
        await settleAuditRecords();
        await Promise.all([disconnectInitializedPrisma(), closeLockPools(), (async () => {
          if (!process.env.SENTRY_DSN) return;
          const sentry = await import("@sentry/node");
          if (sentry.getClient() && !await sentry.flush(1_000)) logger.warn("Telemetry flush timed out");
        })()]);
        logger.info("HTTP server shutdown complete");
      } catch (failure) {
        logger.error("HTTP server shutdown failed", failure);
        exitCode = 1;
      }
      clearTimeout(forceTimer);
      if (!timedOut) process.exit(exitCode);
    });
    closeWebSocketServer();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

main().catch((err) => {
  logger.error("Failed to start:", err);
  process.exit(1);
});
