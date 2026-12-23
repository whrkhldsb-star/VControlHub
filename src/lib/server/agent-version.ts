/**
 * The Agent builds this hub installs, one per platform. Each moves only when its own script changes, so a
 * change to the Linux Agent does not tell every Windows node to run its install command again for the same
 * script. Installed Agents report their build on every poll. A Linux Agent from 1.5.0 on installs the Linux
 * build itself when it is idle (agentSelfUpdateFor); older ones keep theirs until they are installed again
 * over SSH, and Windows Agents until a new install command is run.
 *
 * Both builds stop a running job when the hub rejects its heartbeat credentials.
 */
export const AGENT_VERSION = "1.5.8";

export const WINDOWS_AGENT_VERSION = "1.5.7";

export type AgentPlatform = "linux" | "windows";

/** The build this hub installs on the platform. */
export function currentAgentVersion(platform: AgentPlatform = "linux"): string {
  return platform === "windows" ? WINDOWS_AGENT_VERSION : AGENT_VERSION;
}

/** Only the 1.x scripts use these installers. Native Agents report their own release tags. */
export function isScriptAgentVersion(version: string): boolean {
  return /^1\.\d+(?:\.\d+)?$/.test(version);
}

/** The native vch-agent reports "vch-agent/<release>". It is replaced only through its own unified handover. */
export function isNativeAgentVersion(version: string | null | undefined): boolean {
  return version?.startsWith("vch-agent/") ?? false;
}

/** A native Agent older than the build this hub pins. Nothing replaces it by itself: the servers page and its details offer the update. */
export function isNativeAgentOutdated(version: string | null | undefined, pinned: string | null | undefined): boolean {
  return !!version && !!pinned && isNativeAgentVersion(version) && version.localeCompare(pinned, "en", { numeric: true }) < 0;
}

export function isAgentOutdated(version: string | null | undefined, platform: AgentPlatform = "linux"): boolean {
  return !!version && isScriptAgentVersion(version) && version.localeCompare(currentAgentVersion(platform), "en", { numeric: true }) < 0;
}
