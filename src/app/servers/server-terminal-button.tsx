"use client";

import { ActionButton } from "@/components/action-button";
import { useI18n } from "@/lib/i18n/use-locale";
import { ServerConnectionAction } from "./server-connection-action";
import type { ServerOverviewDetailsServer } from "./server-overview-details";
import { useSshTerminal } from "@/components/ssh-terminal-context";

type Props = {
  server: Pick<ServerOverviewDetailsServer, "id" | "name" | "host" | "port" | "operatingSystem" | "storageNode">;
  /** What has to be settled before the terminal opens, such as a form that is not saved. */
  requestConnect?: (open: () => void) => void;
};

/** Opens a shell on the server. While one is open the button goes to its tab, and a second one opens another. */
export function ServerTerminalButton({ server, requestConnect = (open) => open() }: Props) {
  const { t } = useI18n();
  const terminal = useSshTerminal();
  const windows = server.operatingSystem === "WINDOWS";
  // A Windows shell uses the OpenSSH binding of the server's storage; its own port is that of the remote desktop.
  const sshPort = windows ? server.storageNode?.port : server.port;
  const open = (newSession = false) => requestConnect(() => terminal.openTerminal({
    serverId: server.id, serverName: server.name,
    host: sshPort ? `${server.host}:${sshPort}` : server.host,
    operatingSystem: windows ? "WINDOWS" : "LINUX",
  }, { newSession }));
  return (
    <>
      <ServerConnectionAction protocol="ssh" serverId={server.id} serverName={server.name} size="sm" block={false} onClick={() => open()} />
      {terminal.hasTerminal?.(server.id) ? (
        <ActionButton variant="ghost" size="sm" aria-label={t("serverCardActions.sshNewSessionAria", { name: server.name })}
          data-server-connection="ssh-new-session" onClick={() => open(true)}>
          {t("serverCardActions.sshNewSession")}
        </ActionButton>
      ) : null}
    </>
  );
}
