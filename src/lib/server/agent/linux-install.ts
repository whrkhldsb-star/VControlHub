import { randomBytes } from "node:crypto";

import type { Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { shellQuote } from "@/lib/shell-quote";
import { delayAgentPoll } from "@/lib/ssh/agent-transport";
import { buildSshParamsFromServer, execRemoteCommand } from "@/lib/ssh/client";
import { withLinuxAgentInstallLock } from "../agent-lifecycle-scripts";
import { isNativeAgentVersion } from "../agent-version";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { AGENT_DRAIN_BUDGET_MS } from "./constants";
import { asRoot } from "./host-scripts";
import { awaitPreviousAgentIdle, stageLinuxAgentToken, tokenHash } from "./identity";
import { withdrawInstallSlot } from "./install-slots";
import { buildAgentPython } from "./python";

const ACTIVATION_WINDOW_MS = 100_000;

// compat(remove by 2027-06-30): legacy script agent sunset
export function installServerAgent(serverId: string, teamId?: string | null, scope: Prisma.ServerWhereInput = {}) {
  return withServerLifecycleLock(serverId, () => installServerAgentUnderLock(serverId, teamId, scope));
}

// compat(remove by 2027-06-30): legacy script agent sunset
export async function installServerAgentUnderLock(serverId: string, teamId?: string | null, scope: Prisma.ServerWhereInput = {}) {
  const server = await prisma.server.findUnique({
    where: { ...scope, id: serverId, teamId },
    include: { sshKey: { select: { teamId: true, privateKey: true, passphrase: true } } },
  });
  if (!server) throw new Error("Server not found");
  // Windows nodes have no SSH channel; the agent is installed manually through
  // prepareWindowsAgentInstall + the bootstrap endpoint instead.
  if (server.operatingSystem === "WINDOWS") throw new BusinessError(t("backend.server.agentManualInstall"));
  const hubUrl = config.app.baseUrl;
  if (!hubUrl) throw new Error("The hub address is not configured: set DOMAIN or APP_BASE_URL to install Agent mode");
  const parsed = new URL(hubUrl);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error("Agent hub URL must use HTTPS");
  }
  if (server.managementMode !== "AGENT") throw new BusinessError(t("backend.server.agentModeRequired"));
  if (!server.enabled) throw new BusinessError(t("backend.server.monitor.disabled"));
  // This installer writes the Python script Agent. A native vch-agent changes only through its unified handover,
  // and a deliberate move back to the script generation goes through a management mode switch.
  if (isNativeAgentVersion(server.agentVersion)) throw new BusinessError(t("backend.server.nativeAgentScriptReinstall"));
  // The install script must travel over SSH, including when replacing a live Agent.
  const hasSshCredential = server.connectionType === "SSH_KEY"
    ? Boolean(server.sshKeyId && server.sshKey?.privateKey)
    : Boolean(server.password);
  if (!hasSshCredential) throw new BusinessError(t("backend.server.agentInstallNeedsSsh"));
  // The first authenticated candidate poll commits the new identity and revokes old pairings.
  const token = `vca_${serverId}_install-${randomBytes(32).toString("base64url")}`;
  const stamp = tokenHash(token);
  const identity = { ...scope, id: server.id, teamId: server.teamId, managementMode: "AGENT" as const, agentTokenHash: server.agentTokenHash };
  const recovery = "/opt/vcontrolhub-agent/.install-" + stamp + "/restore.sh";
  // Deliver agent.py (containing the bearer token) over SSH stdin rather than
  // command argv so local users cannot read the token from /proc/<pid>/cmdline.
  const pythonSource = buildAgentPython(hubUrl, token, recovery);
  const unit = `[Unit]\nDescription=VControlHub Agent\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=/usr/bin/python3 /opt/vcontrolhub-agent/agent.py\nRestart=on-failure\nRestartSec=5\nNoNewPrivileges=true\n\n[Install]\nWantedBy=multi-user.target\n`;
  const ssh = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
  const run = async (script: string, tokenHash = server.agentTokenHash, stdin?: string) => {
    // Once activation succeeds the previous agent identity is obsolete. The
    // cleanup still uses the original pinned SSH connection under the host lock.
    const result = await execRemoteCommand({ ...ssh,
      expectedIdentity: ssh.expectedIdentity && { ...ssh.expectedIdentity, tokenHash },
      command: asRoot(withLinuxAgentInstallLock(script)),
      ...(stdin !== undefined ? { stdin } : {}),
      timeout: 60_000 });
    if (result.exitCode !== 0) {
      const reason = (result.stderr || result.stdout || "Agent installation failed").trim();
      if (reason === "The Agent needs python3") throw new BusinessError(t("backend.server.agentPythonRequired"));
      if (reason === "The Agent needs systemd") throw new BusinessError(t("backend.server.agentSystemdRequired"));
      throw new Error(reason);
    }
  };
  const paths = `dir=/opt/vcontrolhub-agent
unit=/etc/systemd/system/vcontrolhub-agent.service
candidate="$dir/.install-${stamp}"`;
  const restore = `if [ -f "$candidate/prepared" ]; then
  [ "$(cat "$dir/install-id" 2>/dev/null || true)" = ${stamp} ] || exit 0
  systemctl stop vcontrolhub-agent.service || true
  for name in agent.py install-id; do
    if [ -f "$candidate/old-$name" ]; then cp -p "$candidate/old-$name" "$dir/$name"; else rm -f "$dir/$name"; fi
  done
  if [ -f "$candidate/old-unit" ]; then cp -p "$candidate/old-unit" "$unit"; else rm -f "$unit"; fi
  systemctl daemon-reload
  if [ -f "$candidate/enabled" ]; then systemctl enable vcontrolhub-agent.service; else systemctl disable vcontrolhub-agent.service || true; fi
  if [ -f "$candidate/active" ]; then systemctl start vcontrolhub-agent.service; fi
fi
rm -rf "$candidate"`;
  const script = [
    "set -eu", "umask 077", paths,
    'command -v python3 >/dev/null || { echo "The Agent needs python3" >&2; exit 1; }',
    'command -v systemctl >/dev/null && command -v systemd-run >/dev/null || { echo "The Agent needs systemd" >&2; exit 1; }',
    'install -d -m 700 "$dir" "$candidate"',
    'cat > "$candidate/agent.py"',
    'test -s "$candidate/agent.py" || { echo "Agent payload missing on stdin" >&2; exit 1; }',
    'python3 -m py_compile "$candidate/agent.py"',
    `printf %s ${shellQuote(stamp)} > "$candidate/install-id"`,
    `printf %s ${shellQuote(unit)} > "$candidate/unit"`,
    'for name in agent.py install-id; do if [ -f "$dir/$name" ]; then cp -p "$dir/$name" "$candidate/old-$name"; fi; done',
    'if [ -f "$unit" ]; then cp -p "$unit" "$candidate/old-unit"; fi',
    'if systemctl is-enabled --quiet vcontrolhub-agent.service; then touch "$candidate/enabled"; fi',
    'if systemctl is-active --quiet vcontrolhub-agent.service; then touch "$candidate/active"; fi',
    `printf %s ${shellQuote(withLinuxAgentInstallLock(["set -eu", paths, restore].join("\n")))} > "$candidate/restore.sh"`,
    'touch "$candidate/prepared"',
    'mv "$candidate/install-id" "$dir/install-id"; mv "$candidate/agent.py" "$dir/agent.py"',
    'install -m 0644 "$candidate/unit" "$unit"',
    "systemctl daemon-reload", "systemctl enable vcontrolhub-agent.service >/dev/null",
    "systemctl restart vcontrolhub-agent.service",
  ].join("\n");
  // The restart stops the running Agent. Staging drains it first: it takes no new claims and
  // reports the work it runs, so the restart interrupts nothing that still owes a receipt.
  const drainUntil = Date.now() + AGENT_DRAIN_BUDGET_MS;
  let staged = await stageLinuxAgentToken(server, token, drainUntil + ACTIVATION_WINDOW_MS);
  try {
    await awaitPreviousAgentIdle(serverId, drainUntil);
  } catch (error) {
    await withdrawInstallSlot(prisma, staged);
    throw error;
  }
  const expires = Date.now() + ACTIVATION_WINDOW_MS;
  staged = await stageLinuxAgentToken(server, token, expires);
  try {
    await run(script, server.agentTokenHash, pythonSource);
    while (Date.now() < expires) {
      if (await prisma.server.findUnique({ where: { id: serverId, agentTokenHash: stamp }, select: { id: true } })) break;
      await delayAgentPoll(500);
    }
    if (Date.now() >= expires) throw new Error("Agent installation authentication timed out");
  } catch (error) {
    // Withdrawing the slot serializes with the first heartbeat. A lost SSH reply
    // after successful activation must never restore obsolete credentials.
    await withdrawInstallSlot(prisma, staged);
    if (!(await prisma.server.findUnique({ where: { id: serverId, agentTokenHash: stamp }, select: { id: true } }))) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        await run(["set -eu", paths, restore].join("\n"));
      } finally {
        await prisma.server.updateMany({ where: identity, data: { agentLastError: reason.slice(0, 1000) } });
      }
      throw error;
    }
  }
  // A dropped cleanup connection after activation cannot undo the new identity.
  await run([paths, 'rm -rf "$candidate"'].join("\n"), stamp).catch(() => undefined);
  return { installed: true };
}
