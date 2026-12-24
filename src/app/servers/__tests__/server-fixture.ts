import type { ServerOverviewDetailsServer } from "../server-overview-details";

/** A Linux server as the page hands it to its details, with what a test is about in place of the ordinary. */
export function detailsServer(overrides: Partial<ServerOverviewDetailsServer> = {}): ServerOverviewDetailsServer {
  return {
    id: "srv_1", name: "prod", host: "203.0.113.10", port: 22, username: "root", enabled: true,
    connectionType: "PASSWORD", managementMode: "DIRECT", sshKey: null,
    pendingCommandCount: 0, targetCount: 0, latestCommands: [], ...overrides,
  };
}
