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
};

export const FILE_AGENT_CONFIG_PATH: Record<FileAgentPlatform, string> = {
  linux: "/etc/vcontrolhub/file-agent.json",
  windows: "%ProgramFiles%\\VControlHub\\file-agent.json",
};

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
  if (input.platform === "windows") {
    return buildWindowsAgentTask("vch-files", false, { json: config, allowInsecureHttp });
  }
  return [
    "(",
    "set -eu",
    "getent group vch-files >/dev/null || groupadd --system vch-files",
    "id -u vch-files >/dev/null 2>&1 || useradd --system --gid vch-files --no-create-home --shell /usr/sbin/nologin vch-files",
    "install -d -m 0711 /etc/vcontrolhub",
    "install -m 0755 ./vch-files /usr/local/bin/vch-files",
    `install -m 0640 -o root -g vch-files /dev/stdin ${FILE_AGENT_CONFIG_PATH.linux} <<'VCH_FILE_AGENT'`,
    config,
    "VCH_FILE_AGENT",
    "cat > /etc/systemd/system/vch-files.service <<'VCH_UNIT'",
    buildLinuxAgentUnit("vch-files", allowInsecureHttp).trimEnd(),
    "VCH_UNIT",
    "systemctl daemon-reload",
    "systemctl enable vch-files.service",
    "systemctl restart vch-files.service",
    ")",
  ].join("\n");
}
