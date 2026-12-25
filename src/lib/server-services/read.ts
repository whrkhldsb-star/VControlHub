/**
 * Reading a server's services and a service's log: a direct read over the channel the assistant's read tools use,
 * never a command request. The list takes `connect` on the server, inside the customer's scope; a log also takes the
 * right to read what commands print, because a service prints the same kind of thing. A foreign server answers like an
 * unknown one. Bounded in time and size, run only when asked.
 */
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { runDirectServerCommand, type DirectChannelServer } from "@/lib/command/direct-channel";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { encodePowerShellProgram } from "@/lib/command/template-command";
import { prisma } from "@/lib/db";
import { AppError, BusinessError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { SshCommandTimeoutError } from "@/lib/ssh/client";
import { markPlatformHost, sortServices } from "./availability";
import { checkedWindowsServiceName, serviceSystemOf, systemdLogCommand } from "./commands";
import { parseSystemdServices, SYSTEMD_LIST_PROGRAM } from "./systemd";
import type { ServiceListDto, ServiceLogDto, ServiceSystem } from "./types";
import { parseWindowsServices, WINDOWS_LIST_SCRIPT, windowsLogScript } from "./windows";
import { recordListedServices } from "./watch-store";

export const SERVICE_READ_TIMEOUT_MS = 20_000;
const LIST_OUTPUT_LIMIT = 2 * 1024 * 1024;
const LOG_OUTPUT_LIMIT = 200_000;

/** Why a server's services cannot be read, as `details.reason`: the page says what to do for each. */
export type ServiceReadRefusal = "disabled" | "agent_required" | "no_login" | "unsupported" | "unreachable" | "timeout" | "failed";

function refuse(reason: ServiceReadRefusal, message: string, status = 409): never {
  throw new BusinessError(message, { reason }, status);
}

/** The service manager a server is read through, or the refusal that says why it cannot be read. */
export function readableSystem(server: DirectChannelServer): ServiceSystem {
  if (!server.enabled) refuse("disabled", apiCopy("apiCopy.services.server.disabled"));
  const windows = server.operatingSystem === "WINDOWS";
  if (windows && server.managementMode !== "AGENT") refuse("agent_required", apiCopy("apiCopy.services.windows.agent.required"));
  const login = server.connectionType === "SSH_KEY" ? Boolean(server.sshKey?.privateKey) : Boolean(server.password);
  if (!windows && server.managementMode !== "AGENT" && !login) refuse("no_login", apiCopy("apiCopy.services.no.login"));
  const system = serviceSystemOf(server);
  if (!system) refuse("unsupported", apiCopy("apiCopy.services.system.unsupported"));
  return system;
}

async function loadReadableServer(session: TeamSession, serverId: string): Promise<{ server: DirectChannelServer; system: ServiceSystem }> {
  const server = await prisma.server.findFirst({
    where: { AND: [{ id: serverId }, serverTeamWhere(session, "connect")] },
    include: { sshKey: true },
  });
  if (!server) throw new NotFoundError(apiCopy("apiCopy.server.not.found.d7783f94"));
  return { server, system: readableSystem(server) };
}

/** The server the services page is about, when this account may read its services; null answers like an unknown one. */
export async function findServicesServer(session: TeamSession, serverId: string) {
  return prisma.server.findFirst({
    where: { AND: [{ id: serverId }, serverTeamWhere(session, "connect")] },
    select: { id: true, name: true, operatingSystem: true },
  });
}

const firstLine = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 300) ?? "";

/** `access`: the scope the server was loaded under, checked again before an SSH fallback. */
export async function readFrom(access: Record<string, unknown>, server: DirectChannelServer, command: string) {
  const signal = AbortSignal.timeout(SERVICE_READ_TIMEOUT_MS + 2_000);
  let outcome: Awaited<ReturnType<typeof runDirectServerCommand>>;
  try {
    outcome = await runDirectServerCommand({
      server, command, teamId: server.teamId, access,
      timeoutMs: SERVICE_READ_TIMEOUT_MS, signal,
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal.aborted || error instanceof SshCommandTimeoutError) refuse("timeout", apiCopy("apiCopy.services.read.timeout"), 504);
    refuse("unreachable", apiCopy("apiCopy.services.read.unreachable", { v0: error instanceof Error ? firstLine(error.message) : "" }), 502);
  }
  if (!outcome.ok) refuse("unreachable", outcome.error, 502);
  // An Agent stops a program at the limit and reports 124, as `timeout` does.
  if (outcome.result.exitCode === 124) refuse("timeout", apiCopy("apiCopy.services.read.timeout"), 504);
  return { transport: outcome.transport, ...outcome.result };
}

export async function listServerServices(session: TeamSession, serverId: string): Promise<ServiceListDto> {
  const { server, system } = await loadReadableServer(session, serverId);
  const program = system === "windows" ? encodePowerShellProgram(WINDOWS_LIST_SCRIPT) : SYSTEMD_LIST_PROGRAM;
  const read = await readFrom(serverTeamWhere(session, "connect"), server, program);
  const stdout = read.stdout.slice(0, LIST_OUTPUT_LIMIT);
  const reason = () => firstLine(maskCommandOutput(read.stderr, 2_000) ?? "") || `exit ${read.exitCode}`;
  let services;
  if (system === "windows") {
    services = parseWindowsServices(stdout);
  } else {
    const listing = parseSystemdServices(stdout);
    if (!listing.supported) refuse("unsupported", apiCopy("apiCopy.services.system.unsupported"));
    services = listing.services.length > 0 || read.exitCode === 0 ? markPlatformHost(listing.services) : null;
  }
  if (!services) refuse("failed", apiCopy("apiCopy.services.read.failed", { v0: reason() }), 502);
  // What the list has just seen holds for the marks it lists; an answer that ended with an error is not all of it.
  if (system === "windows" || read.exitCode === 0) await recordListedServices(server.id, services);
  return { system, services: sortServices(services), transport: read.transport, readAt: new Date().toISOString() };
}

export async function readServiceLog(session: TeamSession, serverId: string, name: string): Promise<ServiceLogDto> {
  if (!sessionHasPermission(session, "command:read")) throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  const { server, system } = await loadReadableServer(session, serverId);
  const program = system === "windows"
    ? encodePowerShellProgram(windowsLogScript(checkedWindowsServiceName(name)))
    : systemdLogCommand(server, name);
  const read = await readFrom(serverTeamWhere(session, "connect"), server, program);
  const raw = [read.stdout, read.stderr].filter((part) => part.trim()).join("\n");
  if (read.exitCode !== 0 && !read.stdout.trim()) {
    refuse("failed", apiCopy("apiCopy.services.log.read.failed", { v0: firstLine(maskCommandOutput(raw, 2_000) ?? "") || `exit ${read.exitCode}` }), 502);
  }
  const text = maskCommandOutput(raw, LOG_OUTPUT_LIMIT) ?? "";
  return { name, system, text, truncated: raw.length > LOG_OUTPUT_LIMIT, readAt: new Date().toISOString() };
}
