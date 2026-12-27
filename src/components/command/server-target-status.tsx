"use client";

import Link from "next/link";
import { serverDetailsHref } from "@/lib/ui/deep-links";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServerOperationTargets } from "@/components/command/inventory-actions";

export type ServerTargetReason = ServerOperationTargets["rows"][number]["reason"] | "disabled";

const reasonLabel = {
  "setup-incomplete": "serversPage.command.nodeSetupIncomplete",
  "recently-offline": "serversPage.command.nodeRecentlyOffline",
  "ssh-not-ready": "serversPage.command.sshNotReady",
  "agent-offline": "serversPage.command.agentOfflineNoSsh",
  "windows-agent-required": "serversPage.command.windowsAgentRequired",
  "windows-agent-offline": "serversPage.command.windowsAgentOffline",
};

export function ServerTargetStatus({ serverId, reason }: { serverId: string; reason: ServerTargetReason }) {
  const { t } = useI18n();
  if (!reason) return null;
  if (reason === "disabled") return <small>{t("serverOverviewCard.disabled")}</small>;
  if (reason === "ssh-fallback") return <div className="text-xs text-[var(--text-secondary)]">{t("serversPage.command.sshFallback")}</div>;
  return <div className="text-xs text-[var(--danger)]">
    {t(reasonLabel[reason])}{" "}
    <Link href={serverDetailsHref(serverId)} className="inline-block py-1 text-[var(--accent)] underline">
      {t("serversPage.create.viewInventory")}
    </Link>
  </div>;
}
