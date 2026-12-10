/**
 * What an operator runs on a node to set up the file Agent (S3-P2-11).
 *
 * Pairing used to hand over a bare JSON object with an empty `root` and leave
 * the rest to the README: where to save it, with which permissions, how to
 * start the program, and that an http hub is refused. The page now shows the
 * finished configuration and the commands for the node's system, ready to copy.
 */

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
  linux: "~/.config/vcontrolhub/file-agent.json",
  windows: "C:\\VControlHub\\file-agent.json",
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
  const insecure = input.hub.startsWith("http://") ? " -allow-insecure-http" : "";
  if (input.platform === "windows") {
    const file = FILE_AGENT_CONFIG_PATH.windows;
    return [
      "New-Item -ItemType Directory -Force C:\\VControlHub | Out-Null",
      "$config = @'",
      config,
      "'@",
      `[System.IO.File]::WriteAllText('${file}', $config)`,
      `icacls '${file}' /inheritance:r /grant:r "$($env:USERNAME):(R,W)" "*S-1-5-32-544:(F)" | Out-Null`,
      `.\\vch-files.exe -config ${file}${insecure}`,
    ].join("\n");
  }
  // Run as the account that will run the Agent: the file is its own, and nobody else's to read.
  const file = FILE_AGENT_CONFIG_PATH.linux;
  return [
    "install -d -m 700 ~/.config/vcontrolhub",
    `(umask 077 && cat > ${file} <<'VCH_FILE_AGENT'`,
    config,
    "VCH_FILE_AGENT",
    ")",
    `./vch-files -config ${file}${insecure}`,
  ].join("\n");
}
