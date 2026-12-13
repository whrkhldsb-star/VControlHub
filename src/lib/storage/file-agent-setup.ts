/**
 * What an operator runs on a node to set up the file Agent.
 *
 * Pairing used to hand over a bare JSON object with an empty `root` and leave
 * the rest to the README: where to save it, with which permissions, how to
 * start the program, and that an http hub is refused. The page now shows the
 * finished configuration and the commands for the node's system, ready to copy.
 */

import { buildLinuxAgentUnit, buildWindowsAgentTask } from "@/lib/agent-install/service-templates";

export type FileAgentPlatform = "linux" | "windows";

export type FileAgentSetupInput = {
  /** The origin this hub is reached at from the node. */
  hub: string;
  token: string;
  /** Absolute path of the directory to share on the node; empty while it is not typed yet. */
  root: string;
  writable: boolean;
  platform: FileAgentPlatform;
  /** The storage node of the share: each share on a host then runs as its own service. */
  nodeId?: string;
};

/** Where a file Agent installed without a node id keeps its configuration. */
export const FILE_AGENT_CONFIG_PATH: Record<FileAgentPlatform, string> = {
  linux: "/etc/vcontrolhub/file-agent.json",
  windows: "%ProgramFiles%\\VControlHub\\file-agent.json",
};

/** A short, stable and file-name-safe name for a node: FNV-1a of its id, computed the same in the browser. */
export function shortNodeId(nodeId: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < nodeId.length; index++) hash = Math.imul(hash ^ nodeId.charCodeAt(index), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

/**
 * One share's standalone file Agent on its host. Shares of different nodes get their own service (or task),
 * configuration and, on Windows, program copy: setting up a second share never rewrites, stops or restarts
 * the first one.
 */
export function fileAgentInstance(platform: FileAgentPlatform, nodeId?: string) {
  const suffix = nodeId ? "-" + shortNodeId(nodeId) : "";
  const configPath = suffix ? FILE_AGENT_CONFIG_PATH[platform].replace("file-agent.json", `file-agent${suffix}.json`) : FILE_AGENT_CONFIG_PATH[platform];
  return { name: "vch-files" + suffix, suffix, configPath };
}

/** Whether `root` is an absolute path on that system, which the Agent requires. */
export function isAbsoluteAgentRoot(root: string, platform: FileAgentPlatform) {
  const value = root.trim();
  if (platform === "windows") return /^[A-Za-z]:[\\/]/.test(value) && value.length > 3;
  return value.startsWith("/") && value.replace(/\/+$/, "").length > 0;
}

export function buildFileAgentConfig(input: Pick<FileAgentSetupInput, "hub" | "token" | "root" | "writable">) {
  return JSON.stringify({ hub: input.hub, token: input.token, root: input.root.trim(), writable: input.writable }, null, 2);
}

/**
 * The commands that save the configuration outside the share, readable by the
 * Agent's account only, and start the Agent. The configuration is written
 * without a byte-order mark: the Agent's JSON reader refuses one.
 */
export function buildFileAgentCommands(input: FileAgentSetupInput) {
  const config = buildFileAgentConfig(input);
  const allowInsecureHttp = input.hub.startsWith("http://");
  const instance = fileAgentInstance(input.platform, input.nodeId);
  if (input.platform === "windows") {
    return buildWindowsAgentTask("vch-files", false, { json: config, allowInsecureHttp, suffix: instance.suffix });
  }
  return [
    "(",
    "set -eu",
    "getent group vch-files >/dev/null || groupadd --system vch-files",
    "id -u vch-files >/dev/null 2>&1 || useradd --system --gid vch-files --no-create-home --shell /usr/sbin/nologin vch-files",
    "install -d -m 0711 /etc/vcontrolhub",
    // install(1) replaces the file instead of writing into it, so a share that already runs keeps its program.
    "install -m 0755 ./vch-files /usr/local/bin/vch-files",
    `install -m 0640 -o root -g vch-files /dev/stdin ${instance.configPath} <<'VCH_FILE_AGENT'`,
    config,
    "VCH_FILE_AGENT",
    `cat > /etc/systemd/system/${instance.name}.service <<'VCH_UNIT'`,
    buildLinuxAgentUnit("vch-files", allowInsecureHttp, instance.configPath).trimEnd(),
    "VCH_UNIT",
    "systemctl daemon-reload",
    `systemctl enable ${instance.name}.service`,
    `systemctl restart ${instance.name}.service`,
    ")",
  ].join("\n");
}
