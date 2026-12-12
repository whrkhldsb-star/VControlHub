import { BusinessError } from "@/lib/errors";
import type { SshEndpointIdentity } from "@/lib/ssh/server-connection-select";
import { t } from "@/lib/i18n/service-translations";
import { dockerRequest, type DockerScope } from "@/lib/docker/engine-client";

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

export function summarizeContainers(list: EngineContainer[]): ComposeContainerSummary[] {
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

export type ComposeTarget = { serverId?: string; expectedTeamId?: string | null; expectedEndpoint?: SshEndpointIdentity };

export async function listAllContainers(target: ComposeTarget): Promise<{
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
