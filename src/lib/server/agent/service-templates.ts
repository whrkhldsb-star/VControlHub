export { buildLinuxAgentUnit, buildWindowsAgentTask } from "@/lib/agent-install/service-templates";

/** Run in a separate unit so stopping the main service cannot kill the updater. */
export function buildLinuxAgentUpdateUnit() {
  return [
    "[Unit]",
    "Description=Apply verified VControlHub Agent update",
    "",
    "[Service]",
    "Type=oneshot",
    "TimeoutStartSec=10min",
    "UMask=0077",
    "NoNewPrivileges=true",
    "ExecStart=/usr/local/bin/vch-agent -config /etc/vcontrolhub/agent.json -state-dir /var/lib/vch-agent -apply-update /usr/local/bin/vch-agent",
    "",
  ].join("\n");
}
