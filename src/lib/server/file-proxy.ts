import { randomUUID } from "node:crypto";
import type { ServerFileProxy } from "@prisma/client";
import { auditUserAction } from "@/lib/auth/audit-log";
import type { SessionPayload } from "@/lib/auth/session";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { AppError, NotFoundError } from "@/lib/errors";
import type { Locale } from "@/lib/i18n/core";
import { t } from "@/lib/i18n/service-translations";
import { createVerifiedSshConfig, resolvePinnedCustomerSshHost } from "@/lib/ssh/client";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { decryptServerPassword, decryptStoredSshKey } from "@/lib/ssh/ssh-key-crypto";
import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { buildFileProxyScript, fileProxyProcessCommand, startFileProxyCommand, sanitizeFileProxyOrigin } from "./file-proxy-script";
import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
import { isServerStorageEndpoint } from "./storage-endpoint";

const FILE_PROXY_TTL_MS = 2 * 60 * 60 * 1000;

function loadProxyServer(id: string, teamId: string | null, cleanup: boolean) {
  return prisma.server.findUnique({
    where: { id, teamId, ...(cleanup ? {} : { enabled: true }) },
    select: {
      ...SSH_CONNECTION_SERVER_SELECT,
      publicUrl: true,
      storageNode: { select: { driver: true, basePath: true, teamId: true, host: true, port: true, hostKeySha256: true } },
    },
  });
}

type ProxyServer = NonNullable<Awaited<ReturnType<typeof loadProxyServer>>>;

/**
 * The server's own login, as every other SSH path builds it: the key only for
 * key login, unlocked when it has a passphrase. Decrypting the key alone left
 * a passphrase-protected key encrypted, and the proxy could not start.
 */
function sshExecCredentials(server: ProxyServer) {
  if (server.connectionType === "SSH_KEY") {
    const key = decryptStoredSshKey(server.sshKey, server.teamId);
    return key ? { privateKey: key.privateKey, ...(key.passphrase ? { passphrase: key.passphrase } : {}) } : {};
  }
  return server.password ? { password: decryptServerPassword(server.password) } : {};
}

const SSH_EXEC_TIMEOUT_MS = 15_000;

// Execute a remote command with an independent command deadline. SSH
// readyTimeout only covers authentication; a remote `ps`, `tail`, or shell
// command can otherwise keep the HTTP request open indefinitely.
async function sshExec(
  server: ProxyServer,
  command: string,
  stdin?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut?: boolean }> {
  const { Client } = await import("ssh2");
  // ssh2 dials `host` as given: a customer server is reached through the public
  // address its hostname was vetted to, never a fresh (re-pointable) lookup.
  const connectHost = server.origin === "CUSTOMER" ? await resolvePinnedCustomerSshHost(server.host) : undefined;
  const sshClient = new Client();

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    let commandStream: { destroy?: () => void } | null = null;
    let timeout: NodeJS.Timeout | null = null;

    const finish = (result: { stdout: string; stderr: string; exitCode: number; timedOut?: boolean }) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      try {
        commandStream?.destroy?.();
      } catch {
        // The stream may already be closed.
      }
      try {
        sshClient.end();
      } catch {
        // Connection teardown is best-effort after the result is decided.
      }
      resolve(result);
    };

    const config = createVerifiedSshConfig({
      host: server.host,
      ...(connectHost ? { connectHost } : {}),
      port: server.port,
      username: server.username,
      hostKeySha256: server.hostKeySha256,
      // Fail closed on unpinned servers, matching the terminal and command
      // channels: this path decrypts and sends the stored login credential,
      // so a TOFU accept would leak it to an on-path impersonator.
      enforceHostKeyPin: true,
      ...sshExecCredentials(server),
    });
    config.readyTimeout = 10000;
    config.timeout = 10000;
    timeout = setTimeout(() => {
      finish({
        stdout,
        stderr: `${stderr}\nRemote command exceeded ${SSH_EXEC_TIMEOUT_MS}ms and was terminated.`,
        exitCode: 124,
        timedOut: true,
      });
    }, SSH_EXEC_TIMEOUT_MS);

    sshClient.on("ready", () => {
      sshClient.exec(command, { pty: false }, (err, stream) => {
        if (err) {
          finish({ stdout, stderr: err.message, exitCode: -1 });
          return;
        }

        commandStream = stream as unknown as { destroy?: () => void };
        const append = (data: Buffer, isError: boolean) => {
          if (settled) return;
          outputBytes += data.length;
          if (outputBytes > 64 * 1024) {
            finish({ stdout: "", stderr: "File proxy command output exceeded its limit", exitCode: -1 });
            return;
          }
          if (isError) stderr += data.toString();
          else stdout += data.toString();
        };
        stream.on("data", (data: Buffer) => append(data, false));
        stream.stderr.on("data", (data: Buffer) => append(data, true));
        stream.on("close", (code: number) => {
          finish({ stdout, stderr, exitCode: code });
        });
        stream.end(stdin);
      });
    });

    sshClient.on("error", (err) => {
      finish({ stdout, stderr: err.message, exitCode: -1 });
    });

    sshClient.connect(config);
  });
}

function requireProxyRoot(server: ProxyServer, locale: Locale) {
  const node = server.storageNode;
  if (!node || findStorageDriverCapabilities(node.driver)?.serverBinding !== "ssh" || !node.basePath.trim()) {
    throw new AppError({ code: "VALIDATION_FAILED", status: 400, message: t("apiServersFileProxy.missingStorageNode", locale) });
  }
  // The temporary Python proxy runs through the server's Linux shell.
  if (server.operatingSystem === "WINDOWS" || !isServerStorageEndpoint(server, node)) {
    throw new AppError({ code: "VALIDATION_FAILED", status: 400, message: t("apiServersFileProxy.endpointMismatch", locale) });
  }
  return node.basePath.trim();
}

/** Only a confirmed stop records "stopped" (`markStopped`); any other state may still have a process. */
function proxyMayBeActive(proxy: ServerFileProxy) {
  return proxy.status !== "stopped";
}

async function checkProxyProcess(server: ProxyServer, pid: number | null, stop: boolean, locale: Locale) {
  const result = pid === null ? null : await sshExec(server, fileProxyProcessCommand(pid, stop));
  if (result?.exitCode === 0) {
    if (result.stdout.trim() === "not_running") return false;
    if (result.stdout.trim() === "proxy_running") {
      if (!stop) return true;
      throw new AppError({ code: "CONFLICT", status: 409, message: t("apiServersFileProxy.stillRunning", locale) });
    }
  }
  throw new AppError({ code: "INTERNAL_ERROR", status: 502, message: t("apiServersFileProxy.unknownStatus", locale) });
}

function markStopped(id: string) {
  return prisma.serverFileProxy.update({
    where: { id }, data: { status: "stopped", pid: null, accessToken: null, expiresAt: null },
  });
}

function runningResponse(server: ProxyServer, proxy: ServerFileProxy) {
  return {
    status: "running",
    proxy: { id: proxy.id, port: proxy.port, accessToken: proxy.accessToken, publicUrl: server.publicUrl, expiresAt: proxy.expiresAt },
  };
}

async function getProxyStatus(server: ProxyServer, proxy: ServerFileProxy | null, locale: Locale) {
  if (proxy && proxyMayBeActive(proxy)) {
    const expired = !proxy.expiresAt || proxy.expiresAt.getTime() <= Date.now();
    const running = await checkProxyProcess(server, proxy.pid, expired || proxy.status !== "running", locale);
    if (running) {
      requireProxyRoot(server, locale);
      return runningResponse(server, proxy);
    }
    await markStopped(proxy.id);
  }
  return { status: "stopped", proxy: null };
}

async function startProxy(
  server: ProxyServer, existing: ServerFileProxy | null, locale: Locale,
  session: SessionPayload, origin: string | null,
) {
  if (!server.publicUrl) return null;
  const serveDir = requireProxyRoot(server, locale);
  if (existing && proxyMayBeActive(existing)) {
    const expired = !existing.expiresAt || existing.expiresAt.getTime() <= Date.now();
    if (await checkProxyProcess(server, existing.pid, expired || existing.status !== "running", locale)) {
      return runningResponse(server, existing);
    }
    await markStopped(existing.id);
  }

  const accessToken = randomUUID();
  const expiresAt = new Date(Date.now() + FILE_PROXY_TTL_MS);
  const script = buildFileProxyScript({
    accessToken, expiresAtMs: expiresAt.getTime(), serveDir, port: 0,
    allowedOrigin: sanitizeFileProxyOrigin(origin),
  });
  const launch = await sshExec(server, startFileProxyCommand, script);
  const process = /^(\d+) (\/tmp\/\.vps_file_proxy_[a-zA-Z0-9]{10})$/.exec(launch.stdout.trim());
  if (launch.exitCode !== 0 || !process || !Number.isSafeInteger(Number(process[1])) || Number(process[1]) <= 0) {
    throw new AppError({ code: "INTERNAL_ERROR", status: 502, message: t("apiServersFileProxy.startFailed", locale) });
  }
  const pid = Number(process[1]);
  const dir = process[2];
  const data = { pid, accessToken, expiresAt, status: "starting", port: 0 };
  // The remote process times out without serving unless we record its PID
  // first. This also makes a crash between release and readiness recoverable.
  const proxy = await prisma.serverFileProxy.upsert({
    where: { serverId_proxyType: { serverId: server.id, proxyType: "python_http" } },
    create: { serverId: server.id, proxyType: "python_http", ...data }, update: data,
  });
  try {
    const ready = await sshExec(server, `set -eu
touch ${dir}/start
i=0
while [ "$i" -lt 50 ]; do
  kill -0 ${pid} || exit 1
  if grep '^PROXY_READY:[0-9][0-9]*$' ${dir}/proxy.out; then exit 0; fi
  sleep 0.2
  i=$((i+1))
done
exit 1`);
    const port = Number(/^PROXY_READY:(\d+)$/.exec(ready.stdout.trim())?.[1]);
    if (ready.exitCode !== 0 || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new AppError({ code: "INTERNAL_ERROR", status: 502, message: t("apiServersFileProxy.startTimeout", locale) });
    }
    await prisma.serverFileProxy.update({ where: { id: proxy.id }, data: { port, status: "running" } });
    await auditUserAction(session.userId, "server.file_proxy.start", {
      serverId: server.id, proxyId: proxy.id, port, expiresAt: expiresAt.toISOString(),
    }, undefined, session.currentTeamId);
    return runningResponse(server, { ...proxy, ...data, port });
  } catch (error) {
    await checkProxyProcess(server, pid, true, locale);
    await markStopped(proxy.id);
    throw error;
  } finally {
    await sshExec(server, `rm -f ${dir}/start ${dir}/proxy.py ${dir}/proxy.out && rmdir ${dir}`).catch(() => undefined);
  }
}

async function stopProxy(server: ProxyServer, proxy: ServerFileProxy | null, locale: Locale, session: SessionPayload) {
  if (proxy && proxyMayBeActive(proxy)) {
    await checkProxyProcess(server, proxy.pid, true, locale);
    await markStopped(proxy.id);
    await auditUserAction(session.userId, "server.file_proxy.stop", {
      serverId: server.id, proxyId: proxy.id, pid: proxy.pid,
    }, undefined, session.currentTeamId);
  }
  return { status: "stopped" };
}

export function manageFileProxy(
  session: SessionPayload, id: string, teamId: string | null, locale: Locale,
  operation: "status" | "start" | "stop", origin: string | null,
) {
  // A transfer holds the server through commit. After waiting, recheck the owner before loading secrets.
  return withServerInUse(id, async () => {
    // One at a time: a status check of a proxy that is still starting stops its process.
    const release = await acquireAdvisoryLock("server-file-proxy", id);
    try {
      const server = await loadProxyServer(id, teamId, operation === "stop");
      if (!server) throw new NotFoundError(t("apiServersFileProxy.serverNotFound", locale));
      const proxy = await prisma.serverFileProxy.findUnique({
        where: { serverId_proxyType: { serverId: id, proxyType: "python_http" } },
      });
      if (operation === "start") return await startProxy(server, proxy, locale, session, origin);
      if (operation === "stop") return await stopProxy(server, proxy, locale, session);
      return await getProxyStatus(server, proxy, locale);
    } finally {
      await release();
    }
  });
}
