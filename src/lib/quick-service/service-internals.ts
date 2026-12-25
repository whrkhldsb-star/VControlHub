/** Shared quick-service operation locks and port reservations. */

import { execFile } from "child_process";
import net from "node:net";
import { promisify } from "node:util";
import { BusinessError, ConflictError } from "@/lib/errors";
import { createLogger } from "@/lib/logging";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import type { ServiceTemplate } from "./types";
import { t } from "@/lib/i18n/service-translations";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { assertTcpPort } from "./service-template";

export {
  safeContainerName,
  assertTcpPort,
  assertImage,
  getRemovableHostVolumes,
  assertExclusiveHostVolumes,
  type HostVolumeDeletionPlan,
  planHubHostVolumeDeletion,
  removeExclusiveHostVolumes,
  validateTemplate,
  parseCommandArgs,
} from "./service-template";
export {
  type QuickServiceDiff,
  type QuickServiceSnapshot,
  redactSnapshotForAudit,
  writeQuickServiceAudit,
  readQuickServiceSnapshot,
  captureQuickServiceSnapshot,
} from "./service-audit";

const runFile = promisify(execFile);
const logger = createLogger("quick-service-internals");

/* -- Concurrency / state guards ----------------------------------------- */

const serviceOperationLocks = new Set<string>();

/**
 * Serialise per-slug mutations: only one operation may run against a given
 * service at a time. Re-entrant calls throw immediately so the UI can
 * surface a friendly error instead of silently queuing.
 */
export async function withServiceOperationLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const normalizedSlug = slug.trim();
  if (serviceOperationLocks.has(normalizedSlug)) {
    // The lock is held per place and service ("hub-host:gitea"); the sentence names the service.
    const name = normalizedSlug.slice(normalizedSlug.lastIndexOf(":") + 1);
    throw new ConflictError(encodeStructuredMessage({ code: "backend.quick-service.busy", params: { name } }));
  }
  serviceOperationLocks.add(normalizedSlug);
  try {
    return await fn();
  } finally {
    serviceOperationLocks.delete(normalizedSlug);
  }
}

/** Test helper: drop any leftover per-process locks/reservations between cases. */
export function resetQuickServiceProcessStateForTests() {
  serviceOperationLocks.clear();
  // reservedPorts / portAllocChains are declared later in this module; call at runtime only.
  resetPortAllocationStateForTests();
}

/** Throws if the service is mid-install (the only state that should block other ops). */
export function assertServiceNotBusy(svc: { slug: string; status?: string | null }) {
  if (svc.status === "installing") {
    throw new ConflictError(encodeStructuredMessage({ code: "backend.quick-service.stillInstalling", params: { name: svc.slug } }));
  }
}

/* -- Port allocation & detection --------------------------------------- */

const PORT_RANGE_MIN = 10000;
const PORT_RANGE_MAX = 65535;
const PORT_MAX_ATTEMPTS = 50;

/**
 * In-process port leases held from allocate/assert until docker -p binds
 * (or install aborts). Combined with the isPortAvailable OS probe this closes
 * the common concurrent-install TOCTOU on a single Node process.
 */
const probeOwner = Symbol("port probe");
const reservedPorts = new Map<number, symbol>();

export function releasePortReservation(port: number, owner = probeOwner): void {
  if (reservedPorts.get(port) === owner) reservedPorts.delete(port);
}

export function releasePortReservations(ports: Iterable<number>, owner = probeOwner): void {
  for (const port of ports) releasePortReservation(port, owner);
}

const portInUse = (port: number, hostPort: number) => new ConflictError(encodeStructuredMessage({
  code: port === hostPort ? "backend.quick-service.portInUseOnTarget" : "backend.quick-service.extraPortInUseOnTarget", params: { port },
}));

export function templateReservedPorts(template: ServiceTemplate, hostPort: number): number[] {
  const ports = [hostPort, ...(template.extraPorts ?? []).map(ep => ep.host)];
  if (new Set(ports).size !== ports.length) throw portInUse(ports.find((p, i) => ports.indexOf(p) !== i)!, hostPort);
  return ports;
}

/**
 * Probe whether a TCP port is free on the hub host by binding it in-process
 * with net.createServer. The previous implementation spawned a `node -e`
 * child per probe, which blocked the event loop (execFileSync) and paid a
 * full process startup per port. Errors (EADDRINUSE, EACCES, ...) resolve
 * false — same swallow semantics as the child probe.
 */
export async function isPortAvailable(port: number): Promise<boolean> {
  assertTcpPort(port);
  if (reservedPorts.has(port)) return false;
  return await new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "0.0.0.0", () => {
      server.close(() => resolve(true));
    });
  });
}

/** Probe free + mark reserved until releasePortReservation. */
export async function reservePort(port: number, owner = probeOwner): Promise<boolean> {
  assertTcpPort(port);
  if (reservedPorts.has(port)) return false;
  if (!(await isPortAvailable(port))) return false;
  if (reservedPorts.has(port)) return false;
  reservedPorts.set(port, owner);
  return true;
}

export async function allocatePort(preferredPort?: number, owner = probeOwner): Promise<number> {
  if (preferredPort) {
    assertTcpPort(preferredPort);
    if (await reservePort(preferredPort, owner)) return preferredPort;
  }
  const tried = new Set<number>();
  for (let i = 0; i < PORT_MAX_ATTEMPTS; i++) {
    const port = PORT_RANGE_MIN + Math.floor(Math.random() * (PORT_RANGE_MAX - PORT_RANGE_MIN + 1));
    if (tried.has(port)) continue;
    tried.add(port);
    if (await reservePort(port, owner)) return port;
  }
  throw new BusinessError(t("backend.quick-service.unableToAllocateAnAvailablePortPleaseSpecify"));
}

/**
 * Hub-host listening-port inventory. `ss(8)` only exists on Linux; on any
 * other platform the probe fails and we return an empty list — warn once per
 * process so operators notice the blind spot without per-request log spam.
 */
let warnedNonLinuxPortInventory = false;

export async function getUsedPorts(): Promise<number[]> {
  try {
    const out = await readListeningSockets();
    return Array.from(parseListeningPorts(out)).sort((a, b) => a - b);
  } catch {
    if (process.platform !== "linux" && !warnedNonLinuxPortInventory) {
      warnedNonLinuxPortInventory = true;
      logger.warn(
        "`ss` listening-port inventory is unavailable on this platform; hub-host used-port list returns empty",
        { platform: process.platform },
      );
    }
    return [];
  }
}

export async function readListeningSockets(): Promise<string> {
  try {
    const { stdout } = await runFile("ss", ["-tlnpH"], { timeout: 5000, encoding: "utf8" });
    return String(stdout);
  } catch {
    const { stdout } = await runFile("ss", ["-tlnp"], { timeout: 5000, encoding: "utf8" });
    return String(stdout);
  }
}

export function findPortLine(output: string, port: number): string | null {
  for (const line of output.split("\n")) {
    const ports = parseListeningPorts(line);
    if (ports.has(port)) return line;
  }
  return null;
}

export function parseListeningPorts(output: string): Set<number> {
  const ports = new Set<number>();
  for (const line of output.split("\n")) {
    const match = line.match(/(?:^|\s)(?:\[.*?\]|[^\s:]+):(\d+)\b/);
    if (!match) continue;
    const port = Number(match[1]);
    if (isValidTcpPort(port)) ports.add(port);
  }
  return ports;
}

/**
 * Local hub only: probe and reserve host + template extra ports until docker binds.
 * Callers for remote targets must skip this and probe the VPS instead.
 */
export async function assertTemplatePortsAvailable(template: ServiceTemplate, hostPort: number, owner: symbol) {
  const ports = templateReservedPorts(template, hostPort);
  try {
    for (const port of ports) {
      if (reservedPorts.get(port) === owner) continue;
      if (!(await reservePort(port, owner))) {
        throw portInUse(port, hostPort);
      }
    }
  } catch (err) {
    releasePortReservations(ports, owner);
    throw err;
  }
}

/** Serialize local port allocation across concurrent install calls in-process. */
const portAllocChains = new Map<string, Promise<unknown>>();

export async function withPortAllocationLock<T>(scope: string, fn: () => Promise<T>): Promise<T> {
  const prev = portAllocChains.get(scope) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => undefined).then(() => gate);
  portAllocChains.set(scope, chained);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (portAllocChains.get(scope) === chained) portAllocChains.delete(scope);
  }
}

function resetPortAllocationStateForTests() {
  reservedPorts.clear();
  portAllocChains.clear();
}
