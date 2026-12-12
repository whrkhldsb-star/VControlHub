/**
 * Docker Compose project lifecycle.
 *
 * Projects are discovered from container labels:
 *   com.docker.compose.project / com.docker.compose.service / ...
 *
 * Actions prefer the real Compose CLI (`docker compose -p <project> ...`)
 * on hub-host or remote VPS (SSH). If the CLI is missing or the project
 * directory is unavailable, fall back to Docker Engine bulk ops filtered by
 * the project label — still project-scoped, never whole-daemon.
 */

import { apiCopy } from "@/lib/i18n/api-copy";
import { BusinessError, ValidationError } from "@/lib/errors";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";
import { loadEnabledServerRef } from "@/lib/ssh/server-target";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { t } from "@/lib/i18n/service-translations";
import { type DockerScope, hubHostDockerScope, remoteVpsDockerScope } from "@/lib/docker/engine-client";
import { assertControlPlaneActionAllowed, classifyControlPlane } from "@/lib/docker/self-protection";
import {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_WORKING_DIR_LABEL,
  COMPOSE_CONFIG_FILES_LABEL,
  type ComposeProjectAction,
  type ComposeActionResult,
  summarizeContainers,
  type ComposeTarget,
  listAllContainers,
} from "./compose-inventory";
import { type ComposeCliUnavailable, tryComposeCli, engineActionOnProjectContainers } from "./compose-execution";

export {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  COMPOSE_WORKING_DIR_LABEL,
  COMPOSE_CONFIG_FILES_LABEL,
  type ComposeProjectAction,
  type ComposeContainerSummary,
  type ComposeProjectSummary,
  type ComposeActionResult,
  groupComposeProjects,
  listComposeProjects,
} from "./compose-inventory";
export {
  type ComposeCliVariant,
  buildComposeCliArgs,
  type ComposeCliUnavailable,
  isComposeCliMissingError,
  isComposeConfigMissingError,
  isComposeCliFallbackError,
} from "./compose-execution";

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

async function resolveScope({ serverId, expectedTeamId, expectedEndpoint }: ComposeTarget): Promise<DockerScope> {
  if (!serverId) return hubHostDockerScope;
  // Unified loader errors (typed, canonical copy) without decrypting creds:
  // the scope descriptor only needs id + name.
  const { server } = await loadEnabledServerRef(serverId, expectedTeamId, expectedEndpoint);
  return remoteVpsDockerScope(server.id, server.name);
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
        // Bounded: `ps` output went to the browser unclipped.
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
