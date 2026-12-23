import { serviceCommand, type OsDialect } from "@/lib/ssh/os-dialect";
import { shellQuote } from "@/lib/shell-quote";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import { isPlatformOwnService } from "@/lib/server-services/availability";
import type { HostedActionType } from "./hosted-tools";
import { normalizeShellLiteral, normalizeTail } from "./hosted-command/command-text";
import { buildConfigRestoreCommand, buildConfigWriteCommand } from "./hosted-command/config-commands";
import {
  buildListFilesCommand,
  buildReadFileCommand,
  buildReadLogsCommand,
  buildSearchFilesCommand,
} from "./hosted-command/file-commands";
import { buildWindowsCommand } from "./hosted-command/windows";

export {
  buildConfigProbeCommand,
  CONFIG_PROBE_MARKER,
  containsRedactionPlaceholder,
  MAX_CONFIG_PATCH_CHARS,
  normalizeConfigContentForWrite,
  normalizeConfigPatchEdits,
  type ConfigPatchEdit,
  type ConfigPatchRefusal,
} from "./hosted-command/config-commands";
export { CONFIG_RESULT_MARKER } from "./hosted-command/config-programs";
export {
  normalizeReadFileRange,
  parseReadFileOutput,
  READ_FILE_BYTE_BUDGET,
  READ_FILE_META_MARKER,
  type ReadFileRange,
} from "./hosted-command/file-commands";
export {
  WINDOWS_STATUS_SCRIPT,
  WINDOWS_SUPPORTED_ACTION_TYPES,
  windowsServiceStatusScript,
} from "./hosted-command/windows";

// ── 根据操作类型构建 shell 命令 ─────────────────────────────

function normalizeIdentifier(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const identifier = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}$/.test(identifier)) return null;
  return identifier;
}

/** Docker image refs may include registry/path and tags (e.g. ghcr.io/org/app:1.0). */
function normalizeDockerImage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const image = value.trim();
  if (!image || image.length > 256) return null;
  if (image.includes("\0") || image.includes("\n") || image.includes("\r") || image.includes(" ")) return null;
  // allow slash for namespaced paths; still ban shell metacharacters
  if (!/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,255}$/.test(image)) return null;
  if (image.includes("..")) return null;
  return image;
}

function normalizePortMappings(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") return null;
  const mappings = value.trim().split(/\s+/).filter(Boolean);
  if (mappings.length > 20) return null;
  for (const mapping of mappings) {
    if (!/^\d{1,5}:\d{1,5}(?:\/[A-Za-z]+)?$/.test(mapping)) return null;
    const [host, containerWithProto] = mapping.split(":");
    const container = containerWithProto?.split("/")[0];
    const hostPort = Number(host);
    const containerPort = Number(container);
    if (!isValidTcpPort(hostPort) || !isValidTcpPort(containerPort)) return null;
  }
  return mappings.join(" ");
}

function normalizeEnvVars(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > 5000) return null;
  try {
    const envObj = JSON.parse(value) as unknown;
    if (!envObj || typeof envObj !== "object" || Array.isArray(envObj)) return null;
    return Object.entries(envObj as Record<string, unknown>)
      .map(([key, rawValue]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) throw new Error("invalid env key");
        if (typeof rawValue !== "string" && typeof rawValue !== "number" && typeof rawValue !== "boolean") throw new Error("invalid env value");
        return `-e ${key}=${shellQuote(String(rawValue))}`;
      })
      .join(" ");
  } catch {
    return null;
  }
}

/** `sudo`: the prefix of this login (`sudoFor`). */
export function buildCommand(actionType: HostedActionType, params: Record<string, unknown>, dialect?: OsDialect, operatingSystem = "LINUX", sudo = dialect?.sudoPattern ?? "sudo -n"): string | null {
  // Windows targets are Agent-managed and get their own fixed PowerShell programs (or the verbatim command).
  if (operatingSystem === "WINDOWS") return buildWindowsCommand(actionType, params);
  // Every command below runs in a POSIX shell.
  if (operatingSystem !== "LINUX") return null;
  const sm = dialect?.serviceManager ?? "systemd";
  switch (actionType) {
    case "get_status":
      return "echo '=== UPTIME ===' && uptime && echo '=== MEMORY ===' && free -h && echo '=== DISK ===' && df -h / && echo '=== CPU ===' && top -bn1 | head -5";

    case "read_logs":
      return buildReadLogsCommand(params);

    case "execute_command": {
      const command = normalizeShellLiteral(params.command);
      return command?.trim() ? command : null;
    }

    case "list_docker_containers":
      return "docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'";

    case "list_files":
      return buildListFilesCommand(params);

    case "search_files":
      return buildSearchFilesCommand(params);

    case "read_file":
      return buildReadFileCommand(params);

    case "get_docker_logs": {
      const containerId = normalizeIdentifier(params.containerId);
      const tail = normalizeTail(params.tail ?? 100);
      if (!containerId || !tail) return null;
      return `docker logs --tail ${tail} -- ${shellQuote(containerId)} 2>&1`;
    }

    case "check_service_status": {
      const svc = normalizeIdentifier(params.serviceName);
      if (!svc) return null;
      return serviceCommand(sm, "status", svc, sudo);
    }

    case "restart_service": {
      const svc = normalizeIdentifier(params.serviceName);
      // The command would travel through what it stops: refused with a sentence where it is proposed.
      if (!svc || isPlatformOwnService(svc)) return null;
      return `${serviceCommand(sm, "restart", svc, sudo)} && ${serviceCommand(sm, "status", svc, sudo)}`;
    }

    case "modify_config":
      // Atomic write with a verified backup; refused and malformed paths build nothing.
      return buildConfigWriteCommand(params);

    case "rollback_config":
      return buildConfigRestoreCommand(params);

    case "deploy_docker": {
      const img = normalizeDockerImage(params.imageName);
      const name = normalizeIdentifier(params.containerName);
      const ports = normalizePortMappings(params.ports);
      const envFlag = normalizeEnvVars(params.envVars);
      if (!img || !name || ports === null || envFlag === null) return null;
      const portFlag = ports ? ports.split(" ").map((port) => `-p ${port}`).join(" ") : "";
      return ["docker run -d", `--name ${name}`, portFlag, envFlag, img].filter(Boolean).join(" ");
    }

    default:
      return null;
  }
}
