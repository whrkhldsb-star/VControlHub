"use client";

import { useTransition } from "react";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { useServerDiagnostics } from "./use-server-diagnostics";
import { useServerForm, type ServerActionState } from "./use-server-form";

export function ServerCreatedNotice({ state, canLaunchCommands }: {
  state: ServerActionState;
  canLaunchCommands: boolean;
}) {
  const { t } = useI18n();
  const id = state.serverId && encodeURIComponent(state.serverId);
  return <Notice tone={state.warning ? "warning" : "success"}>
    <p className="break-words">{state.success}</p>
    {state.serverId && state.directRdp && <WindowsNextSteps serverId={state.serverId} />}
    <div className="mt-2 flex flex-wrap gap-2">
      {id && state.commandReady && canLaunchCommands && (
        <ButtonLink size="sm" href={`/commands?serverId=${id}`}>{t("serversPage.create.runCommand")}</ButtonLink>
      )}
      <ButtonLink size="sm" variant="secondary" href={id ? `/servers?serverId=${id}#servers-nodes` : "/servers#servers-nodes"}>
        {t("serversPage.create.viewInventory")}
      </ButtonLink>
    </div>
  </Notice>;
}

function WindowsNextSteps({ serverId }: { serverId: string }) {
  const { t } = useI18n();
  const { diagnosticRun, runRealtimeDiagnostics } = useServerDiagnostics(serverId, true, "rdp", true);
  const [state, switchMode] = useServerForm("switch-to-agent");
  const [pending, startTransition] = useTransition();
  function enableAgent() {
    const data = new FormData();
    data.set("serverId", serverId);
    startTransition(() => switchMode(data));
  }
  return <>
    <div className="mt-2 flex flex-wrap gap-2">
      <ActionButton type="button" size="sm" variant="secondary" disabled={diagnosticRun.status === "loading"} onClick={runRealtimeDiagnostics}>
        {t(diagnosticRun.status === "loading" ? "serverOverviewDetails.diagnosing" : "serversPage.windows.probeRdp")}
      </ActionButton>
      {!state.success && <ActionButton type="button" size="sm" variant="secondary" disabled={pending} onClick={enableAgent}>
        {t(pending ? "serversPage.windows.saving" : "serversPage.windows.switchForCommands")}
      </ActionButton>}
    </div>
    {diagnosticRun.status === "error" && <p role="alert" className="mt-2 text-[var(--danger)]">{diagnosticRun.message}</p>}
    {diagnosticRun.status === "success" && <p role="status" className="mt-2">{diagnosticRun.summary}</p>}
    {state.error && <p role="alert" className="mt-2 text-[var(--danger)]">{state.error}</p>}
    {state.success && <p role="status" className="mt-2">{t("serversPage.windows.switchedToAgent")}</p>}
  </>;
}
