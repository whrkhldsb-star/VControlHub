"use client";

import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import type { OutdatedAgent, OutdatedAgents } from "@/lib/server/agent/outdated-agents";
import { useAgentUpdates } from "./use-agent-updates";

/** Says which servers run an older native Agent than this hub offers, and updates them with one press. */
export function AgentUpdateNotice({ latest, servers }: OutdatedAgents) {
  const { t } = useI18n();
  const { run, start } = useAgentUpdates(servers);
  const names = (list: OutdatedAgent[]) => list.map((server) => server.name).join(t("common.listSeparator"));
  const connected = servers.filter((server) => server.online);
  const silent = servers.filter((server) => !server.online);

  if (run?.current) {
    return (
      <Notice compact className="mb-4">
        <p>{t("serversPage.agentUpdates.updating", { name: run.current.name, position: run.current.position, total: run.total })}</p>
        {run.current.position < run.total ? <p>{t("serversPage.agentUpdates.keepOpen")}</p> : null}
      </Notice>
    );
  }
  if (servers.length === 0 && !run) return null;
  return (
    <div className="mb-4 space-y-2">
      {run && run.updated > 0 ? <Notice compact tone="success">{t("serversPage.agentUpdates.updated", { count: run.updated, latest })}</Notice> : null}
      {run?.failed.map(({ name, reason }) => <Notice key={name} compact tone="warning">{name}{t("common.colon")}{reason}</Notice>)}
      {run?.silent ? <Notice compact tone="warning">{t("serversPage.agentUpdates.silent", { name: run.silent })}</Notice> : null}
      {servers.length > 0 ? (
        <Notice compact title={t("serversPage.agentUpdates.title", { count: servers.length, latest })}
          action={connected.length > 0 ? { label: t("serversPage.agentUpdates.start", { count: connected.length }), onClick: () => void start() } : undefined}>
          {connected.length > 0 ? <p>{t("serversPage.agentUpdates.connected", { names: names(connected) })}</p> : null}
          {silent.length > 0 ? <p>{t("serversPage.agentUpdates.offline", { names: names(silent) })}</p> : null}
        </Notice>
      ) : null}
    </div>
  );
}
