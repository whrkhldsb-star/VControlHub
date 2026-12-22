import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { Client } from "ssh2";
import { config as appConfig } from "@/lib/config/env";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { getSshEnforceHostKeyPin } from "@/lib/settings/cached-flags";
import { isRecord } from "@/lib/type-guards";
import {
  assertSshClientOpen,
  buildSshParamsFromServer,
  connectSsh,
  createSshConfig,
  resolveDialParams,
  stripHostKeyFingerprintPrefix,
  type SshConnectionParams,
} from "./client-connection";
import { HostKeyNotPinnedError } from "./refusals";

type PooledSsh = {
  client: Client;
  active: number;
  idleTimer: NodeJS.Timeout | null;
  closed: boolean;
};

const sshPool = new Map<string, { pending: Promise<PooledSsh>; dial: AbortController }>();
const sshFailureBackoff = new Map<string, { until: number; message: string; level: string | undefined }>();

/**
 * A pooled dial refused while the pool waits out a failed connection. It keeps that failure's ssh2 level, which is how
 * callers tell a refused login, a timeout or an unreachable host from other failures, and nothing else of it.
 */
class SshReconnectPausedError extends Error {
  constructor(message: string, readonly level: string | undefined) {
    super(message);
    this.name = "SshReconnectPausedError";
  }
}

function sshPoolKey(input: SshConnectionParams) {
  return createHash("sha256").update(JSON.stringify({
    host: input.host,
    connectHost: input.connectHost ?? null,
    port: input.port,
    username: input.username,
    privateKey: input.privateKey ?? null,
    passphrase: input.passphrase ?? null,
    password: input.password ?? null,
    hostKeySha256: stripHostKeyFingerprintPrefix(input.hostKeySha256),
    enforceHostKeyPin: input.enforceHostKeyPin ?? getSshEnforceHostKeyPin(),
  })).digest("hex");
}

function shouldPoolSsh(input: SshConnectionParams) {
  return !input.freshConnection && !input.onHostKeySha256 && !input.rejectUnknownHostKeyAfterCapture;
}

async function acquirePooledSsh(rawInput: SshConnectionParams) {
  const input = await resolveDialParams(rawInput);
  const key = sshPoolKey(input);
  const backoff = sshFailureBackoff.get(key);
  if (backoff && backoff.until > Date.now()) {
    throw new SshReconnectPausedError(t("backend.ssh.reconnectPaused", { message: backoff.message }), backoff.level);
  }
  if (backoff) sshFailureBackoff.delete(key);

  let slot = sshPool.get(key);
  if (!slot) {
    const dial = new AbortController();
    let handshakeCompleted = false;
    const pending = connectSsh(createSshConfig(input), dial.signal).then((client) => {
      handshakeCompleted = true;
      assertSshClientOpen(client);
      const entry: PooledSsh = { client, active: 0, idleTimer: null, closed: false };
      const close = () => {
        entry.closed = true;
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        if (sshPool.get(key) === slot) sshPool.delete(key);
      };
      client.once("close", close);
      client.once("end", close);
      client.on("error", close);
      sshFailureBackoff.delete(key);
      return entry;
    }).catch((error) => {
      if (sshPool.get(key) !== slot) throw error;
      sshPool.delete(key);
      if (!handshakeCompleted) {
        sshFailureBackoff.set(key, {
          until: Date.now() + appConfig.ssh.failureBackoffMs,
          message: error instanceof Error ? error.message : String(error),
          level: isRecord(error) && typeof error.level === "string" ? error.level : undefined,
        });
      }
      throw error;
    });
    slot = { pending, dial };
    sshPool.set(key, slot);
  }
  const entry = await slot.pending;
  slot.dial.signal.throwIfAborted();
  if (entry.closed) {
    if (sshPool.get(key) === slot) sshPool.delete(key);
    return acquirePooledSsh(input);
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  entry.active += 1;
  return { key, entry };
}

function releasePooledSsh(key: string, entry: PooledSsh) {
  entry.active = Math.max(0, entry.active - 1);
  if (entry.active === 0 && !entry.closed) {
    entry.idleTimer = setTimeout(() => {
      if (entry.active === 0 && sshPool.get(key)) {
        sshPool.delete(key);
        entry.closed = true;
        entry.client.end();
      }
    }, appConfig.ssh.poolIdleTimeoutMs);
    entry.idleTimer.unref?.();
  }
}

export async function closeSshPool() {
  const entries = [...sshPool.values()];
  sshPool.clear();
  sshFailureBackoff.clear();
  await Promise.allSettled(entries.map(async ({ pending, dial }) => {
    dial.abort();
    const entry = await pending;
    entry.closed = true;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.client.end();
  }));
}

function waitForSshResource<T>(resource: Promise<T>, signal: AbortSignal | undefined, release: (value: T) => void): Promise<T> {
  if (!signal) return resource;
  return new Promise((resolve, reject) => {
    let cancelled = false;
    const abort = () => { cancelled = true; reject(new DOMException("SSH connection wait cancelled", "AbortError")); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    resource.then((value) => {
      signal.removeEventListener("abort", abort);
      if (cancelled) release(value);
      else resolve(value);
    }, (error) => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

export async function withReusableSshClient<T>(
  input: SshConnectionParams,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  if (!shouldPoolSsh(input)) {
    const dial = await resolveDialParams(input);
    const client = await waitForSshResource(connectSsh(createSshConfig(dial)), input.signal, client => { client.end(); });
    try {
      assertSshClientOpen(client);
      return await operation(client);
    } finally {
      client.end();
    }
  }
  const { key, entry } = await waitForSshResource(acquirePooledSsh(input), input.signal, ({ key, entry }) => releasePooledSsh(key, entry));
  try {
    assertSshClientOpen(entry.client);
    return await operation(entry.client);
  } finally {
    releasePooledSsh(key, entry);
  }
}

export function execCommandOnClient(
  client: Client,
  command: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
  stdin?: string | Buffer,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  // Cap accumulated output. execRemoteCommand is only used for small control
  // output (pids, statuses, `tail -5`); without a bound a chatty or misbehaving
  // remote command streams unbounded data straight into a growing string and
  // OOMs the Node process. Mirrors the maxBytes guard in readRemoteFile.
  const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    assertSshClientOpen(client);
    let commandStream: { close?: () => void; destroy?: () => void } | null = null;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      client.off("close", disconnected);
      client.off("end", disconnected);
      client.off("error", fail);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        commandStream?.close?.();
        commandStream?.destroy?.();
      } catch { /* best-effort channel teardown */ }
      reject(error);
    };
    const disconnected = () => fail(new Error("SSH connection closed before command completion"));
    const aborted = () => fail(new DOMException("SSH command cancelled", "AbortError"));
    const timer = setTimeout(() => {
      fail(new Error(`Command timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    client.once("close", disconnected);
    client.once("end", disconnected);
    client.on("error", fail);
    signal?.addEventListener("abort", aborted, { once: true });

    const failOversized = () => {
      fail(new Error(`Command output exceeded ${MAX_OUTPUT_BYTES} bytes; aborted`));
    };

    client.exec(command, (err, stream) => {
      if (err) {
        fail(err);
        return;
      }
      commandStream = stream as unknown as { close?: () => void; destroy?: () => void };
      stream.on("error", fail);
      if (settled) {
        try { commandStream.close?.(); commandStream.destroy?.(); } catch { /* late channel cleanup */ }
        return;
      }
      let stdout = "";
      let stderr = "";
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let bytes = 0;
      stream.on("data", (data: Buffer) => {
        if (settled) return;
        bytes += data.length;
        if (bytes > MAX_OUTPUT_BYTES) return failOversized();
        stdout += stdoutDecoder.write(data);
      });
      stream.stderr.on("data", (data: Buffer) => {
        if (settled) return;
        bytes += data.length;
        if (bytes > MAX_OUTPUT_BYTES) return failOversized();
        stderr += stderrDecoder.write(data);
      });
      stream.on("close", (code: number | null) => {
        if (settled) return;
        if (typeof code !== "number" || !Number.isInteger(code)) {
          fail(new Error("SSH command channel closed without an exit status"));
          return;
        }
        settled = true;
        cleanup();
        resolve({ stdout: stdout + stdoutDecoder.end(), stderr: stderr + stderrDecoder.end(), exitCode: code });
      });
      if (stdin !== undefined) {
        stream.end(stdin);
      }
    });
  });
}

async function assertCurrentCommandEndpoint(input: SshConnectionParams) {
  if (!input.expectedIdentity) return;
  const { prisma } = await import("@/lib/db");
  const current = await prisma.server.findUnique({
    where: {
      id: input.expectedIdentity.serverId, teamId: input.expectedIdentity.teamId, enabled: true,
      team: { isNot: { deletedAt: { not: null } } },
      host: input.expectedIdentity.endpoint?.host ?? input.host, port: input.port, username: input.username, hostKeySha256: input.hostKeySha256,
      managementMode: input.agentServerId ? "AGENT" : "DIRECT",
      ...(input.agentServerId && { agentTokenHash: input.expectedIdentity.tokenHash }),
    },
    select: { id: true },
  });
  if (!current) throw new BusinessError(t("backend.command.connectionChanged"));
}

export type RemoteCommandInput = SshConnectionParams & { command: string; stdin?: string | Buffer; timeout?: number; signal?: AbortSignal; preferAgent?: boolean };

export async function executeSshCommand(input: RemoteCommandInput, agentFallback: boolean) {
 if (agentFallback && input.agentServerId) {
   if (!input.hostKeySha256) throw new HostKeyNotPinnedError();
   // The node could have changed while its Agent job was pending. Verify the
   // saved endpoint and credential again before opening a fallback connection.
   const { prisma } = await import("@/lib/db");
   const { SSH_CONNECTION_SERVER_SELECT } = await import("./server-connection-select");
   const current = await prisma.server.findUnique({
     where: { id: input.agentServerId, enabled: true, managementMode: "AGENT", host: input.expectedIdentity?.endpoint?.host ?? input.host,
       port: input.port, username: input.username, hostKeySha256: input.hostKeySha256,
       ...(input.expectedIdentity && { teamId: input.expectedIdentity.teamId, agentTokenHash: input.expectedIdentity.tokenHash }) },
     select: SSH_CONNECTION_SERVER_SELECT,
   });
   if (!current) throw new BusinessError(t("backend.command.connectionChanged"));
   const login = await buildSshParamsFromServer(current, current.sshKey, current.teamId);
   if (login.password !== input.password || login.privateKey !== input.privateKey || login.passphrase !== input.passphrase) {
     throw new BusinessError(t("backend.command.connectionChanged"));
   }
 } else {
   await assertCurrentCommandEndpoint(input);
 }
 if (!shouldPoolSsh(input)) {
   const dial = await resolveDialParams(input);
   const client = await waitForSshResource(connectSsh(createSshConfig(dial)), input.signal, (client) => { client.end(); });
   try {
     await assertCurrentCommandEndpoint(input);
     return await execCommandOnClient(client, input.command, input.timeout ?? 120_000, input.signal, input.stdin);
   } finally {
     client.end();
   }
 }
 const { key, entry } = await waitForSshResource(acquirePooledSsh(input), input.signal, ({ key, entry }) => releasePooledSsh(key, entry));
 try {
   await assertCurrentCommandEndpoint(input);
   return await execCommandOnClient(entry.client, input.command, input.timeout ?? 120_000, input.signal, input.stdin);
 } finally {
   releasePooledSsh(key, entry);
 }
}
