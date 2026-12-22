import { writeAuditLog } from "@/lib/auth/audit-log";
import type { SessionPayload } from "@/lib/auth/session";
import { serverProfileTeamWhere } from "@/lib/auth/team-scope";
import { executeCommandWithAgent } from "@/lib/command/agent-dispatch";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { powershellLiteral, withWindowsAgentInstallLock } from "../agent-lifecycle-scripts";
import { isNativeAgentOutdated } from "../agent-version";
import { AGENT_PENDING_GRACE_MS } from "./constants";
import { POWERSHELL_ENABLE_TLS12 } from "./host-scripts";
import { nativeWindowsAgentRelease, type NativeAgentArchitecture, type NativeWindowsAgentRelease } from "./native-release";
import { agentHubOrigin } from "./unified-config";
import { awaitAgentHandover, WINDOWS_HANDOVER_WAIT_SECONDS } from "./windows-install";

const UPDATE_TASK = "VCH-AgentUpdate";
/** The download and its check have to fit into one web request; a slower host is told to try again. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Only an update job starts this task: it tells one apart among a server's Agent jobs. */
const UPDATE_JOB_MARKER = `Start-ScheduledTask -TaskName '${UPDATE_TASK}'`;
/**
 * How long the task an update job started may still be at work after the job reported: the handover wait, then
 * stopping and starting the Agent (20 and 30 seconds), and the same again if the new build has to be swapped back.
 */
const SWAP_WINDOW_MS = (WINDOWS_HANDOVER_WAIT_SECONDS + 120) * 1_000;

/**
 * What the one-shot SYSTEM task runs next to the program: it lets the hub pause the Agent once its claimed work is
 * reported, as an installer does, swaps the program and starts it. The configuration, the credential and paired
 * file shares stay as they are. A build that does not keep running for five seconds is swapped back.
 */
export function nativeAgentUpdateScript(hub: string, version: string) {
  return [
    "$ErrorActionPreference = 'Stop'",
    POWERSHELL_ENABLE_TLS12,
    "$exe = Join-Path $PSScriptRoot 'vch-agent.exe'",
    "$next = Join-Path $PSScriptRoot 'vch-agent.next.exe'",
    "$prev = $exe + '.prev'",
    "$task = @{ TaskName = 'vch-agent'; TaskPath = '\\' }",
    "function Stop-Agent {",
    "  Stop-ScheduledTask @task",
    "  for ($i = 0; $i -lt 40 -and (Get-ScheduledTask @task).State -eq 'Running'; $i++) { Start-Sleep -Milliseconds 500 }",
    "}",
    "function Start-Agent {",
    "  Start-ScheduledTask @task",
    "  $running = 0",
    "  for ($i = 0; $i -lt 30 -and $running -lt 5; $i++) {",
    "    Start-Sleep -Seconds 1",
    "    if ((Get-ScheduledTask @task).State -eq 'Running') { $running++ } else { $running = 0 }",
    "  }",
    "  return $running -ge 5",
    "}",
    "try {",
    withWindowsAgentInstallLock([
      "$token = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'agent.json') | ConvertFrom-Json).control.token",
      ...awaitAgentHandover(hub, version, "('Bearer ' + $token)"),
      "Copy-Item -LiteralPath $exe -Destination $prev -Force",
      "Stop-Agent",
      "$ok = $false",
      "try { Copy-Item -LiteralPath $next -Destination $exe -Force; $ok = Start-Agent } catch { }",
      "if (-not $ok) { Stop-Agent; Copy-Item -LiteralPath $prev -Destination $exe -Force; $ok = Start-Agent }",
      "if ($ok) { Remove-Item -LiteralPath $prev -Force }",
    ].join("\n")),
    "} finally {",
    "  Remove-Item -LiteralPath $next, $PSCommandPath -Force -ErrorAction SilentlyContinue",
    `  Unregister-ScheduledTask -TaskName '${UPDATE_TASK}' -TaskPath '\\' -Confirm:$false`,
    "}",
  ].join("\n");
}

/**
 * The job the running Agent gets: download the pinned build, check it, and start the task above. Everything that can
 * fail for a reason the operator should read (no route to GitHub, a wrong file) fails here, before anything changes.
 * The task is no child of the Agent it replaces. One line of at most 8,191 characters, cmd.exe's limit, whose
 * double-quoted part therefore holds neither double quotes nor percent signs.
 */
export function nativeAgentUpdateCommand(hub: string, release: NativeWindowsAgentRelease) {
  const program = (arch: NativeAgentArchitecture) => {
    const { url, size, sha256 } = release.programs[arch];
    return `@(${powershellLiteral(url)},${size},${powershellLiteral(sha256)})`;
  };
  const script = Buffer.from(nativeAgentUpdateScript(hub, release.version), "utf8").toString("base64");
  const steps = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    POWERSHELL_ENABLE_TLS12,
    "$dir=Join-Path $env:ProgramFiles 'VControlHub'",
    "if((Get-Content -Raw -LiteralPath (Join-Path $dir 'agent.json')|ConvertFrom-Json).update.enabled){throw 'This Agent updates itself from its own signed channel.'}",
    "$next=Join-Path $dir 'vch-agent.next.exe'",
    `$p=if($env:PROCESSOR_ARCHITECTURE -eq 'ARM64'){${program("arm64")}}else{${program("amd64")}}`,
    "(New-Object Net.WebClient).DownloadFile($p[0],$next)",
    // Not Get-FileHash: Windows PowerShell does not find it where PowerShell 7 put its modules first.
    "$bytes=[IO.File]::ReadAllBytes($next)",
    "$hash=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-','')",
    "if($bytes.Length -ne $p[1] -or $hash -ne $p[2]){Remove-Item -LiteralPath $next -Force;throw 'The download is not the build this hub pins.'}",
    "$run=Join-Path $dir 'update.ps1'",
    `[IO.File]::WriteAllBytes($run,[Convert]::FromBase64String('${script}'))`,
    "$q=[string][char]34",
    "$action=New-ScheduledTaskAction -Execute powershell.exe -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File '+$q+$run+$q)",
    `Register-ScheduledTask -TaskName '${UPDATE_TASK}' -Action $action -User SYSTEM -RunLevel Highest -Force|Out-Null`,
    `Start-ScheduledTask -TaskName '${UPDATE_TASK}'`,
  ];
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "try{${steps.join(";")}}catch{[Console]::Error.WriteLine($_.Exception.Message);exit 1}"`;
}

/**
 * An earlier update of this server's Agent that is still going to run, or whose task may still be swapping the
 * program: one queued before the hub restarted, or one that reported a moment ago. A job no Agent can take any more
 * (claims refuse a pending job past its timeout and grace) or whose lease ran out blocks nothing.
 */
async function earlierUpdateUnderWay(serverId: string, now = new Date()): Promise<boolean> {
  const since = (ms: number) => new Date(now.getTime() - ms);
  const job = await prisma.serverAgentJob.findFirst({
    where: {
      serverId, commandTargetId: null, command: { contains: UPDATE_JOB_MARKER },
      OR: [
        { status: "PENDING", createdAt: { gt: since(DOWNLOAD_TIMEOUT_MS + AGENT_PENDING_GRACE_MS) } },
        { status: "CLAIMED", leaseExpiresAt: { gt: now } },
        { status: "COMPLETED", exitCode: 0, completedAt: { gt: since(SWAP_WINDOW_MS) } },
        // Asked to stop and not answered: it may have started the task before it was asked.
        { status: "CANCELLED", completedAt: null, updatedAt: { gt: since(SWAP_WINDOW_MS) } },
      ],
    },
    select: { id: true },
  });
  return job !== null;
}

/** Updates the native Agent of a connected Windows server to the build this hub pins, through that Agent itself. */
export async function updateNativeWindowsAgent(serverId: string, session: SessionPayload): Promise<{ version: string }> {
  const release = nativeWindowsAgentRelease();
  if (!release) throw new BusinessError(t("backend.server.nativeAgentUnpublished"));
  const hub = agentHubOrigin.safeParse(config.app.baseUrl);
  if (!hub.success) throw new BusinessError(t("backend.server.agentHubOrigin"));
  const server = await prisma.server.findFirst({
    where: { id: serverId, operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true, AND: serverProfileTeamWhere(session) },
    select: { teamId: true, agentTokenHash: true, agentVersion: true, host: true, port: true, username: true, hostKeySha256: true },
  });
  if (!server) throw new BusinessError(t("backend.server.agentModeRequired"));
  if (!isNativeAgentOutdated(server.agentVersion, release.version)) throw new BusinessError(t("backend.server.agentUpdateNotNeeded"));
  // Two updates of one Agent would download over each other's program and remove each other's task. The lock is this
  // request's own, on a connection of its own: it ends with the request, and with that connection if the hub stops.
  const unlock = await tryAcquireAdvisoryLock("native-agent-update", serverId);
  if (!unlock) throw new BusinessError(t("backend.server.agentUpdateUnderWay"));
  let result: Awaited<ReturnType<typeof executeCommandWithAgent>>;
  try {
    if (await earlierUpdateUnderWay(serverId)) throw new BusinessError(t("backend.server.agentUpdateUnderWay"));
    result = await executeCommandWithAgent({
      serverId, command: nativeAgentUpdateCommand(hub.data, release), timeoutMs: DOWNLOAD_TIMEOUT_MS,
      expectedIdentity: { teamId: server.teamId, tokenHash: server.agentTokenHash, endpoint: server },
    });
  } finally {
    await unlock();
  }
  if (!result) throw new BusinessError(t("backend.server.agentUpdateOffline"));
  if (result.exitCode !== 0) {
    throw new BusinessError(t("backend.server.agentUpdateFailed", { reason: result.stderr.trim().slice(0, 500) || `exit ${result.exitCode}` }));
  }
  await writeAuditLog({
    actorType: "USER", actorId: session.userId, teamId: server.teamId, action: "server.agent_update",
    detail: { serverId, from: server.agentVersion, to: release.version },
  });
  return { version: release.version };
}
