import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * Docker Compose project lifecycle (FEAT-P0-2 completion).
 *
 * Projects are discovered from container labels:
 *   com.docker.compose.project / com.docker.compose.service / ...
 *
 * Actions prefer the real Compose CLI (`docker compose -p <project> ...`)
 * on hub-host or remote VPS (SSH). If the CLI is missing or the project
 * directory is unavailable, fall back to Docker Engine bulk ops filtered by
 * the project label — still project-scoped, never whole-daemon.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { BusinessError, ValidationError } from "@/lib/errors";
import { createLogger } from "@/lib/logging";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";
import { execRemoteCommand } from "@/lib/ssh/client";
import { loadEnabledServerForSsh, loadEnabledServerRef } from "@/lib/ssh/server-target";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { t } from "@/lib/i18n/service-translations";
import { shellQuote } from "@/lib/shell-quote";
import {
  dockerRequest,
  type DockerScope,
  hubHostDockerScope,
  remoteVpsDockerScope,
} from "@/lib/docker/engine-client";
import { assertControlPlaneActionAllowed, classifyControlPlane } from "@/lib/docker/self-protection";

const runFile = promisify(execFile);
const logger = createLogger("docker-compose-projects");

export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
export const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
export const COMPOSE_WORKING_DIR_LABEL = "com.docker.compose.project.working_dir";
export const COMPOSE_CONFIG_FILES_LABEL = "com.docker.compose.project.config_files";

export type ComposeProjectAction =
  | "ps"
  | "up"
  | "down"
  | "start"
  | "stop"
  | "restart";

export type ComposeContainerSummary = {
  id: string;
  name: string;
  state: string;
  status: string;
  image: string;
  service: string | null;
};

export type ComposeProjectSummary = {
  project: string;
  containerCount: number;
  runningCount: number;
  services: string[];
  workingDir: string | null;
  configFiles: string | null;
  containers: ComposeContainerSummary[];
};

export type ComposeActionResult = {
  project: string;
  action: ComposeProjectAction;
  mode: "compose-cli" | "engine-fallback";
  scope: DockerScope;
  stdout?: string;
  stderr?: string;
  containers?: ComposeContainerSummary[];
  message: string;
  /** The project holds VControlHub's own containers and the action ran on a typed confirmation. */
  selfTarget?: boolean;
};

const PROJECT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export function assertValidComposeProjectName(project: string): string {
  const name = project.trim();
  if (!PROJECT_NAME_RE.test(name)) {
    throw new ValidationError(
      apiCopy("apiCopy.invalid.compose.project.name.allowed.letters.digits.max.128.fea319f2"),
    );
  }
  return name;
}

function containerName(raw: unknown): string {
  if (Array.isArray(raw) && typeof raw[0] === "string") {
    return String(raw[0]).replace(/^\//, "");
  }
  if (typeof raw === "string") return raw.replace(/^\//, "");
  return "";
}

type EngineContainer = {
  Id?: string;
  Names?: string[];
  State?: string;
  Status?: string;
  Image?: string;
  Labels?: Record<string, string>;
};

function summarizeContainers(list: EngineContainer[]): ComposeContainerSummary[] {
  return list.map((c) => ({
    id: c.Id ?? "",
    name: containerName(c.Names) || (c.Id ?? "").slice(0, 12),
    state: c.State ?? "unknown",
    status: c.Status ?? "",
    image: c.Image ?? "",
    service: c.Labels?.[COMPOSE_SERVICE_LABEL] ?? null,
  }));
}

export function groupComposeProjects(containers: EngineContainer[]): ComposeProjectSummary[] {
  const map = new Map<string, EngineContainer[]>();
  for (const c of containers) {
    const project = c.Labels?.[COMPOSE_PROJECT_LABEL]?.trim();
    if (!project) continue;
    const list = map.get(project) ?? [];
    list.push(c);
    map.set(project, list);
  }

  return Array.from(map.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([project, list]) => {
      const services = Array.from(
        new Set(
          list
            .map((c) => c.Labels?.[COMPOSE_SERVICE_LABEL])
            .filter((s): s is string => Boolean(s && s.trim())),
        ),
      ).sort();
      const first = list[0];
      return {
        project,
        containerCount: list.length,
        runningCount: list.filter((c) => (c.State ?? "").toLowerCase() === "running").length,
        services,
        workingDir: first?.Labels?.[COMPOSE_WORKING_DIR_LABEL] ?? null,
        configFiles: first?.Labels?.[COMPOSE_CONFIG_FILES_LABEL] ?? null,
        containers: summarizeContainers(list),
      };
    });
}

type ComposeTarget = { serverId?: string; expectedTeamId?: string | null; expectedEndpoint?: SshEndpointIdentity };

async function listAllContainers(target: ComposeTarget): Promise<{
  containers: EngineContainer[];
  scope: DockerScope;
  dockerAvailable: boolean;
  message?: string;
}> {
  const { result, scope } = await dockerRequest("/containers/json?all=true", {
    unavailableData: [],
    loggerScope: "docker:compose:list",
    ...target,
  });
  if (!result.ok && result.dockerAvailable === false) {
    return {
      containers: [],
      scope,
      dockerAvailable: false,
      message: result.message,
    };
  }
  if (!result.ok) {
    const msg =
      result.data && typeof result.data === "object" && "message" in result.data
        ? String((result.data as { message?: unknown }).message ?? t("backend.docker.listFailed"))
        : t("backend.docker.listFailed");
    throw new BusinessError(msg);
  }
  const containers = Array.isArray(result.data) ? (result.data as EngineContainer[]) : [];
  return {
    containers,
    scope,
    dockerAvailable: result.dockerAvailable !== false,
    message: result.message,
  };
}

export async function listComposeProjects(serverId?: string, expectedTeamId?: string | null, expectedEndpoint?: SshEndpointIdentity): Promise<{
  projects: ComposeProjectSummary[];
  scope: DockerScope;
  dockerAvailable: boolean;
  message?: string;
}> {
  const listed = await listAllContainers({ serverId, expectedTeamId, expectedEndpoint });
  return {
    projects: groupComposeProjects(listed.containers),
    scope: listed.scope,
    dockerAvailable: listed.dockerAvailable,
    message: listed.message,
  };
}

async function resolveScope({ serverId, expectedTeamId, expectedEndpoint }: ComposeTarget): Promise<DockerScope> {
  if (!serverId) return hubHostDockerScope;
  // Unified loader errors (typed, canonical copy) without decrypting creds:
  // the scope descriptor only needs id + name.
  const { server } = await loadEnabledServerRef(serverId, expectedTeamId, expectedEndpoint);
  return remoteVpsDockerScope(server.id, server.name);
}

async function runLocalCommand(
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await runFile(args[0]!, args.slice(1), {
      timeout: timeoutMs,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout: String(stdout), stderr: String(stderr), exitCode: 0 };
  } catch (error) {
    const err = error as {
      code?: string | number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    if (err.code === "ENOENT") {
      throw Object.assign(new Error("docker CLI not found"), { code: "ENOENT" });
    }
    return {
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? "command failed"),
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
}

async function runRemoteDockerCommand(
  serverId: string,
  command: string,
  timeoutMs: number,
  expectedTeamId?: string | null,
  expectedEndpoint?: SshEndpointIdentity,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  // Unified SSH-target loader (typed not-found/disabled errors).
  const { ssh } = await loadEnabledServerForSsh(serverId, expectedTeamId, expectedEndpoint);
  const result = await execRemoteCommand({
    ...ssh,
    preferAgent: true,
    command,
    timeout: timeoutMs,
  });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode ?? 1,
  };
}

/**
 * How Compose is run on a host: the Docker CLI plugin (`docker compose`), else the standalone binary
 * (`docker-compose`) — what Debian's and older installs have. Docker's `docker.io` package ships neither.
 */
export type ComposeCliVariant = "plugin" | "standalone";

export function buildComposeCliArgs(
  project: string,
  action: ComposeProjectAction,
  options: { removeVolumes?: boolean; workingDir?: string | null; configFiles?: string | null },
  variant: ComposeCliVariant = "plugin",
): { argv: string[]; remoteCommand: string; timeoutMs: number } {
  const timeoutMs =
    action === "up" || action === "down" ? 300_000 : action === "ps" ? 30_000 : 120_000;

  const base: string[] = variant === "plugin" ? ["docker", "compose", "-p", project] : ["docker-compose", "-p", project];
  // Prefer original compose files/working dir when labels expose them.
  if (options.workingDir && options.workingDir.startsWith("/") && !options.workingDir.includes("..")) {
    base.push("--project-directory", options.workingDir);
  }
  if (options.configFiles) {
    for (const file of options.configFiles.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (file.startsWith("/") && !file.includes("..")) {
        base.push("-f", file);
      }
    }
  }

  switch (action) {
    case "ps":
      // docker-compose 1.x has no --format; its table is shown as it is.
      base.push(...(variant === "plugin" ? ["ps", "--format", "json"] : ["ps"]));
      break;
    case "up":
      base.push("up", "-d", "--remove-orphans");
      break;
    case "down":
      base.push("down", "--remove-orphans");
      if (options.removeVolumes) base.push("-v");
      break;
    case "start":
      base.push("start");
      break;
    case "stop":
      base.push("stop");
      break;
    case "restart":
      base.push("restart");
      break;
    default:
      throw new ValidationError(apiCopy("apiCopy.unsupported.compose.action.ddb1db9c", { v0: String(action) }));
  }

  const remoteCommand = base.map(shellQuote).join(" ");
  return { argv: base, remoteCommand, timeoutMs };
}

/** Why the Compose CLI did not run an action: Compose itself is not installed, or the project's files are not there. */
export type ComposeCliUnavailable = "cli-missing" | "config-missing";

type ComposeCliAttempt =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; reason: ComposeCliUnavailable; stdout: string; stderr: string };

/** One run of an action through one way of invoking Compose. Throws on an ordinary Compose failure. */
async function runComposeVariant(
  project: string,
  action: ComposeProjectAction,
  target: ComposeTarget,
  options: { removeVolumes?: boolean; workingDir?: string | null; configFiles?: string | null },
  variant: ComposeCliVariant,
): Promise<ComposeCliAttempt> {
  const { serverId, expectedTeamId, expectedEndpoint } = target;
  const { argv, remoteCommand, timeoutMs } = buildComposeCliArgs(project, action, options, variant);
  let result: Awaited<ReturnType<typeof runLocalCommand>>;
  try {
    result = serverId
      ? await runRemoteDockerCommand(serverId, remoteCommand, timeoutMs, expectedTeamId, expectedEndpoint)
      : await runLocalCommand(argv, timeoutMs);
  } catch (error) {
    // No docker CLI on this host at all, only Engine access: as when the
    // Compose plugin is missing, the Engine fallback can still act. The
    // thrown ENOENT used to skip it, so status and start simply failed.
    if (!serverId && (error as { code?: unknown }).code === "ENOENT") {
      return { ok: false, reason: "cli-missing", stdout: "", stderr: `${argv[0]} CLI not found` };
    }
    throw error;
  }

  if (result.exitCode === 0) {
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  }

  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  // Only treat *CLI/plugin/config absence* as fallback-eligible.
  // Do NOT match bare "not found" / "no such file" / "compose file" — those also appear in
  // real compose failures (image pull, volume path, invalid compose YAML) and would silently
  // fall through to Engine start/stop, masking a failed `up`/`down` as a partial success.
  // A shell answers 127 for a command it cannot find (a remote host without docker-compose).
  if (result.exitCode === 127 || isComposeCliMissingError(combined)) {
    return { ok: false, reason: "cli-missing", stdout: result.stdout, stderr: result.stderr };
  }
  if (isComposeConfigMissingError(combined)) {
    return { ok: false, reason: "config-missing", stdout: result.stdout, stderr: result.stderr };
  }

  throw new BusinessError(
    (result.stderr || result.stdout || t("backend.docker.composeActionFailed", { action })).slice(0, 800),
  );
}

/**
 * Run an action through Compose: the `docker compose` plugin first, else the standalone `docker-compose` (what
 * Debian's packages and older installs provide; the image's docker.io has no plugin, so `up` could never run on the
 * hub host). `unavailable` says why neither ran it, so a caller can fall back or say what to install.
 */
async function tryComposeCli(
  project: string,
  action: ComposeProjectAction,
  target: ComposeTarget,
  options: { removeVolumes?: boolean; workingDir?: string | null; configFiles?: string | null },
): Promise<{ ok: boolean; stdout: string; stderr: string; mode: "compose-cli"; unavailable?: ComposeCliUnavailable }> {
  const scope = target.serverId ?? "hub-host";
  const plugin = await runComposeVariant(project, action, target, options, "plugin");
  if (plugin.ok) return { ok: true, stdout: plugin.stdout, stderr: plugin.stderr, mode: "compose-cli" };
  let attempt: ComposeCliAttempt = plugin;
  if (plugin.reason === "cli-missing") {
    logger.info("docker compose plugin unavailable; trying docker-compose", { project, action, serverId: scope });
    try {
      attempt = await runComposeVariant(project, action, target, options, "standalone");
    } catch (error) {
      // A status read is shown from the container labels instead; anything else is the action's own failure.
      if (action !== "ps") throw error;
      attempt = { ok: false, reason: "cli-missing", stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }
    if (attempt.ok) return { ok: true, stdout: attempt.stdout, stderr: attempt.stderr, mode: "compose-cli" };
  }
  logger.info("compose CLI unavailable or project config missing; will fall back", {
    project,
    action,
    serverId: scope,
    reason: attempt.reason,
    stderr: attempt.stderr.slice(0, 300),
  });
  return { ok: false, stdout: attempt.stdout, stderr: attempt.stderr, mode: "compose-cli", unavailable: attempt.reason };
}

/** True when Compose itself is missing or miswired on the host: neither the plugin nor the standalone binary ran. */
export function isComposeCliMissingError(combinedLower: string): boolean {
  const text = combinedLower.toLowerCase();
  // Plugin / binary missing
  if (text.includes("is not a docker command")) return true;
  if (text.includes("unknown command") && (text.includes("compose") || text.includes("docker"))) {
    return true;
  }
  if (text.includes("docker compose") && text.includes("plugin")) return true;
  if (text.includes("compose: command not found") || text.includes("docker-compose: command not found")) {
    return true;
  }
  // dash's wording ("sh: 1: docker-compose: not found"), and a host without docker at all.
  if (text.includes("docker-compose: not found") || text.includes("docker: command not found") || text.includes("docker: not found")) {
    return true;
  }
  // When `docker compose` is unknown, flags like -p are parsed by docker CLI itself
  if (text.includes("unknown shorthand flag") || (text.includes("unknown flag") && text.includes("compose"))) {
    return true;
  }
  // Local ENOENT surfaces as this message from runComposeVariant
  if (text.includes("docker cli not found") || text.includes("docker-compose cli not found")) return true;
  return false;
}

/** True when Compose ran but cannot load the project's files (or its working directory) on this host. */
export function isComposeConfigMissingError(combinedLower: string): boolean {
  const text = combinedLower.toLowerCase();
  // No compose project files / working dir (specific phrases only)
  if (text.includes("no configuration file")) return true;
  if (text.includes("can't find a suitable configuration file")) return true;
  if (text.includes("could not find a suitable configuration file")) return true;
  if (text.includes("couldn't find a project")) return true;
  if (text.includes("couldn't find env file") || text.includes("could not find env file")) return true;
  return false;
}

/**
 * True when compose CLI itself is missing/miswired or no project config can be loaded —
 * safe to fall back to label-scoped Engine API ops. False for ordinary compose business errors.
 */
export function isComposeCliFallbackError(combinedLower: string): boolean {
  return isComposeCliMissingError(combinedLower) || isComposeConfigMissingError(combinedLower);
}

/**
 * Bulk container lifecycle through the docker CLI: `docker start|stop
 * c1 c2 ...` (or `docker rm -f` for remove) is one process / one SSH
 * round-trip instead of N serial Engine requests (the previous per-container
 * loop made project start/stop/restart/down O(n) sequential HTTP calls).
 * Returns true when the bulk command succeeded; false when it failed or the
 * CLI could not run at all, so the caller can retry per-container through the
 * Engine API with the original error aggregation.
 */
async function tryEngineBulkActionViaCli(
  action: "start" | "stop" | "remove",
  ids: string[],
  target: ComposeTarget,
): Promise<boolean> {
  const { serverId, expectedTeamId, expectedEndpoint } = target;
  if (ids.length === 0) return true;
  const argv = ["docker", ...(action === "remove" ? ["rm", "-f"] : [action]), ...ids];
  try {
    const result = serverId
      ? await runRemoteDockerCommand(serverId, argv.map(shellQuote).join(" "), 120_000, expectedTeamId, expectedEndpoint)
      : await runLocalCommand(argv, 120_000);
    if (result.exitCode === 0) return true;
    logger.warn("bulk container action failed via docker CLI; falling back to per-container Engine API", {
      action,
      count: ids.length,
      scope: serverId ?? "hub-host",
      stderr: result.stderr.slice(0, 300),
    });
    return false;
  } catch (error) {
    // e.g. docker CLI missing locally (ENOENT) — the Engine API path may still work.
    logger.warn("bulk container action could not run via docker CLI; falling back to per-container Engine API", {
      action,
      scope: serverId ?? "hub-host",
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function engineActionOnProjectContainers(
  project: string,
  action: "start" | "stop" | "restart" | "remove",
  target: ComposeTarget,
  snapshot?: Awaited<ReturnType<typeof listAllContainers>>,
): Promise<ComposeContainerSummary[]> {
  const listed = snapshot ?? await listAllContainers(target);
  // requestDockerEngine resolves missing socket as ok:true + dockerAvailable:false for list UX.
  // Lifecycle fallback must never treat that as a successful start/stop/remove.
  if (listed.dockerAvailable === false) {
    throw new BusinessError(
      listed.message ?? t("backend.docker.unavailable"),
    );
  }
  const targets = listed.containers.filter(
    (c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === project,
  );
  if (targets.length === 0) {
    throw new BusinessError(
      t( "backend.docker.composeNoContainers",{project}));
  }

  // Restart has no satisfied state. Dispatch it once per container because
  // a partially successful batch cannot be retried safely.
  const targetIds = targets.map((c) => c.Id).filter((id): id is string => Boolean(id));
  if (action === "restart" || !(await tryEngineBulkActionViaCli(action, targetIds, target))) {
    for (const c of targets) {
      const id = c.Id;
      if (!id) continue;
      let path = "";
      let method: "POST" | "DELETE" = "POST";
      if (action === "start") path = `/containers/${id}/start`;
      else if (action === "stop") path = `/containers/${id}/stop`;
      else if (action === "restart") path = `/containers/${id}/restart`;
      else if (action === "remove") {
        // Docker Engine ContainerRemove is DELETE (match api/docker/containers).
        path = `/containers/${id}?force=true`;
        method = "DELETE";
      } else continue;

      const { result } = await dockerRequest(path, {
        method,
        unavailableData: {},
        loggerScope: "docker:compose:fallback",
        ...target,
      }).catch(error => {
        if (action === "restart") logger.warn("project container restart outcome unknown", { project, id, serverId: target.serverId });
        throw error;
      });
      if (action === "restart") logger.info("project container restart result", { project, id, serverId: target.serverId, status: result.status });
      if (result.dockerAvailable === false) {
        throw new BusinessError(
          result.message ?? t("backend.docker.unavailable"),
        );
      }
      // 304 = already started/stopped — treat as success
      if (!result.ok && result.status !== 304 && result.status !== 204) {
        const msg =
          result.data && typeof result.data === "object" && "message" in result.data
            ? String((result.data as { message?: unknown }).message ?? t("backend.docker.containerActionFailed", { action, status: result.status }))
            : t("backend.docker.containerActionFailed", { action, status: result.status });
        throw new BusinessError(apiCopy("apiCopy..542a0b4e", { v0: String(msg), v1: String(id.slice(0, 12)) }));
      }
    }
  }

  const after = await listAllContainers(target);
  return summarizeContainers(
    after.containers.filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === project),
  );
}

export async function runComposeProjectAction(input: {
  project: string;
  action: ComposeProjectAction;
  serverId?: string;
  expectedTeamId?: string | null;
  expectedEndpoint?: SshEndpointIdentity;
  removeVolumes?: boolean;
  /** The operator typed the project's name to confirm acting on VControlHub's own project (hub host only). */
  confirmSelfTarget?: boolean;
}): Promise<ComposeActionResult> {
  // Filled in by the guard below: whether the action ran on VControlHub's own project.
  const outcome = { selfTarget: false };
  const result = await runGuardedComposeProjectAction(input, outcome);
  return outcome.selfTarget ? { ...result, selfTarget: true } : result;
}

async function runGuardedComposeProjectAction(input: {
  project: string;
  action: ComposeProjectAction;
  serverId?: string;
  expectedTeamId?: string | null;
  expectedEndpoint?: SshEndpointIdentity;
  removeVolumes?: boolean;
  confirmSelfTarget?: boolean;
}, outcome: { selfTarget: boolean }): Promise<ComposeActionResult> {
  const project = assertValidComposeProjectName(input.project);
  const action = input.action;
  const target = { serverId: input.serverId, expectedTeamId: input.expectedTeamId, expectedEndpoint: input.expectedEndpoint };
  const scope = await resolveScope(target);
  // Concurrent lifecycle ops on the same project (esp. down/up) race on engine state.
  // ps stays unlocked (read-only). Resource key includes server scope.
  const lockResource = `${scope.scope}:${scope.serverId ?? "local"}:${project}`;
  const releaseLock =
    action === "ps"
      ? null
      : await acquireAdvisoryLock("docker-compose", lockResource);
  try {

  // Snapshot labels for working dir / compose files
  const listed = await listAllContainers(target);
  const projectContainers = listed.containers.filter(
    (c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === project,
  );
  const first = projectContainers[0];
  const workingDir = first?.Labels?.[COMPOSE_WORKING_DIR_LABEL] ?? null;
  const configFiles = first?.Labels?.[COMPOSE_CONFIG_FILES_LABEL] ?? null;

  // Lifecycle mutations require a reachable Docker engine. List path may return
  // ok:true + dockerAvailable:false for empty UX; never complete up/down/start as success.
  if (action !== "ps" && listed.dockerAvailable === false) {
    throw new BusinessError(
      listed.message ?? t("backend.docker.unavailable"),
    );
  }

  // On the hub host a project can be VControlHub's own: `down` or `stop` there ends the API this request
  // came through, and `restart`/`up` interrupt every user. The first is refused, the rest need the typed
  // confirmation. `start` only brings containers up.
  if (!input.serverId && (action === "stop" || action === "restart" || action === "down" || action === "up")) {
    assertControlPlaneActionAllowed({
      containers: listed.containers, targets: projectContainers, action, confirmSelfTarget: input.confirmSelfTarget,
    });
    const roles = classifyControlPlane(listed.containers);
    outcome.selfTarget = projectContainers.some((container) => container.Id && roles.has(container.Id));
  }

  if (action === "ps") {
    // Prefer live compose ps; fall back to engine summary.
    const cli = await tryComposeCli(project, "ps", target, { workingDir, configFiles });
    if (cli.ok) {
      return {
        project,
        action,
        mode: "compose-cli",
        scope,
        // Bounded (A6-07): `ps` output went to the browser unclipped.
        stdout: cli.stdout.slice(0, 64 * 1024),
        stderr: cli.stderr.slice(0, 16 * 1024),
        containers: summarizeContainers(projectContainers),
        message: `Compose project "${project}" status loaded via docker compose`,
      };
    }
    return {
      project,
      action,
      mode: "engine-fallback",
      scope,
      containers: summarizeContainers(projectContainers),
      message: `Compose project "${project}" status loaded from container labels`,
    };
  }

  // A failed or interrupted project-wide restart does not identify which
  // containers already restarted. Use the same label-scoped Engine snapshot
  // for this action whether the Compose plugin is present or absent.
  const verifiedFiles = configFiles?.split(",").map(file => file.trim());
  const hasConfig = verifiedFiles?.every(file => file.startsWith("/") && !file.includes("..") && !/[\r\n\0]/.test(file))
    && projectContainers.every(container => container.Labels?.[COMPOSE_CONFIG_FILES_LABEL] === configFiles);
  if (action === "restart" || (!hasConfig && (action === "stop" || action === "start"))) {
    const containers = await engineActionOnProjectContainers(project, action, target, listed);
    return {
      project, action, mode: "engine-fallback", scope, containers,
      message: `${action}: ${containers.length} container(s) for project "${project}" via Engine API`,
    };
  }

  // For the other lifecycle mutations, try compose CLI first.
  const cli = hasConfig && await tryComposeCli(project, action, target, {
    removeVolumes: input.removeVolumes === true,
    workingDir,
    configFiles,
  });
  if (cli && cli.ok) {
    const after = await listAllContainers(target);
    const containers = summarizeContainers(
      after.containers.filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === project),
    );
    return {
      project,
      action,
      mode: "compose-cli",
      scope,
      stdout: cli.stdout.slice(0, 4000),
      stderr: cli.stderr.slice(0, 2000),
      containers,
      message: `Compose project "${project}" ${action} completed via docker compose`,
    };
  }

  // The Engine can start existing containers, but cannot apply the project's configuration.
  if (action === "start") {
    const containers = await engineActionOnProjectContainers(project, "start", target);
    return {
      project,
      action,
      mode: "engine-fallback",
      scope,
      containers,
      message: `Compose CLI unavailable; started ${containers.length} container(s) for project "${project}" via Engine API`,
    };
  }
  if (action === "stop") {
    const containers = await engineActionOnProjectContainers(project, "stop", target);
    return {
      project,
      action,
      mode: "engine-fallback",
      scope,
      containers,
      message: `Compose CLI unavailable; stopped ${containers.length} container(s) for project "${project}" via Engine API`,
    };
  }
  if (action === "down" && !input.removeVolumes) {
    // Volume removal requires Compose's project configuration.
    await engineActionOnProjectContainers(project, "stop", target);
    const containers = await engineActionOnProjectContainers(project, "remove", target);
    return {
      project,
      action,
      mode: "engine-fallback",
      scope,
      containers,
      message: `Compose CLI unavailable; removed ${containers.length || projectContainers.length} container(s) for project "${project}" via Engine API (volumes kept)`,
    };
  }

  // Bringing a project up, or down with its volumes, needs Compose itself with the project's files; the Engine
  // cannot apply a configuration. Say which of the two is missing here, and what to do about it: "unsupported
  // action: up" sent the operator looking for a bug.
  if (action === "up" || action === "down") {
    throw new BusinessError(composeUnavailableMessage(project, hasConfig ? (cli ? cli.unavailable : undefined) : "unknown-config", configFiles));
  }
  throw new BusinessError(t("backend.docker.composeUnsupportedAction", { action }));
  } finally {
    if (releaseLock) await releaseLock();
  }
}

/**
 * Why a project could not be brought up (or down with its volumes) where it runs, in words that say what to do:
 * Compose is not installed on the host, its containers do not say where their Compose files are, or those files
 * are not readable here (a console in a container does not see the host's paths unless they are mounted).
 */
export function composeUnavailableMessage(
  project: string,
  reason: ComposeCliUnavailable | "unknown-config" | undefined,
  configFiles: string | null,
): string {
  if (reason === "cli-missing") return t("backend.docker.composeCliMissing");
  if (reason === "unknown-config") return t("backend.docker.composeConfigUnknown", { project });
  return t("backend.docker.composeConfigUnavailable", { project, files: configFiles ?? "" });
}
