/**
 * Why Windows refuses an account at the remote desktop. guacd has one status for a locked, a disabled and an expired
 * account; the server itself knows which, until when, and where the wrong passwords come from. Its Agent runs as
 * SYSTEM and is asked directly, as the services page does; lifting a lock is a change and is filed as a command.
 */
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { runDirectServerCommand } from "@/lib/command/direct-channel";
import { submitPersonCommand } from "@/lib/command/person-submission";
import { encodePowerShellProgram, windowsPowerShellCommand } from "@/lib/command/template-command";
import { prisma } from "@/lib/db";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { localWindowsAccount, parseWindowsAccount, windowsAccountScript, windowsUnlockLine } from "./windows-account-program";
import type { AccountUnlockFiled, WindowsAccountState } from "./windows-account-types";

const READ_TIMEOUT_MS = 20_000;

async function findDesktopServer(session: SessionPayload, serverId: string) {
  const access = serverTeamWhere(session, "connect");
  const server = await prisma.server.findFirst({
    where: { AND: [{ id: serverId, enabled: true, operatingSystem: "WINDOWS" }, access] },
    include: { sshKey: true },
  });
  if (!server) throw new NotFoundError(apiCopy("apiCopy.server.not.found.d7783f94"));
  return { server, access };
}

/** The account a desktop signs in with, when it is one of the server's own: a domain's is locked and unlocked in the domain. */
function ownAccount(server: { username: string; rdpDomain: string | null }): string {
  const account = localWindowsAccount(server.username, server.rdpDomain);
  if (!account) throw new BusinessError(apiCopy("apiCopy.rdp.account.notLocal"), { reason: "not_local" }, 409);
  return account;
}

export async function readWindowsAccount(session: SessionPayload, serverId: string): Promise<WindowsAccountState> {
  const { server, access } = await findDesktopServer(session, serverId);
  if (server.managementMode !== "AGENT") throw new BusinessError(apiCopy("apiCopy.rdp.account.agentRequired"), { reason: "agent_required" }, 409);
  const account = ownAccount(server);
  const outcome = await runDirectServerCommand({
    server, command: encodePowerShellProgram(windowsAccountScript(account)), teamId: server.teamId, access,
    timeoutMs: READ_TIMEOUT_MS, signal: AbortSignal.timeout(READ_TIMEOUT_MS + 2_000),
  }).catch(() => null);
  const read = outcome?.ok && outcome.result.exitCode === 0 ? parseWindowsAccount(outcome.result.stdout) : null;
  if (!read) throw new BusinessError(apiCopy("apiCopy.rdp.account.unread"), { reason: "unread" }, 502);
  return { account, ...read, canUnlock: read.state === "locked" && sessionHasPermission(session, "command:create") };
}

/** Files the command that lifts the lock: at once for whoever may run commands, else for approval. */
export async function unlockWindowsAccount(session: SessionPayload, serverId: string): Promise<AccountUnlockFiled> {
  const { server } = await findDesktopServer(session, serverId);
  const account = ownAccount(server);
  const filed = await submitPersonCommand(session, {
    title: `Unlock Windows account: ${account}`, command: windowsPowerShellCommand(windowsUnlockLine(account)), serverIds: [server.id],
    ...(sessionHasPermission(session, "command:execute") ? {} : { approvalRequired: true }),
  });
  return { commandId: filed.id, waitsForApproval: filed.status === "PENDING_APPROVAL" };
}
