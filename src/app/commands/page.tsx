import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { getCommandRequestDetailForViewer, listCommandTargetOptions } from "@/lib/command/service";
import { NotFoundError } from "@/lib/errors";
import { firstSearchParams } from "@/lib/http/first-search-param";
import { getSnippet, snippetViewer } from "@/lib/snippet/service";
import { STARTER_SNIPPETS } from "@/lib/snippet/starters";
import { PageHeader, PageShell } from "@/components/page-shell";
import { Notice } from "@/components/ui-primitives";
import { commandToWriteAgain } from "@/lib/command/powershell-script";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { DirectCommandComposer, type CommandDraft } from "@/components/command/direct-command-composer";

export const dynamic = "force-dynamic";

export default async function CommandsPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requirePagePermission("command:create", { redirectTo: "/commands" });
  const locale = await getServerLocale();
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  const header = <PageHeader eyebrow={tr("commandsPage.eyebrow")} title={tr("commandsPage.title")} description={tr("commandsPage.desc")} />;
  if (!sessionHasPermission(session, "server:read")) return <PageShell>{header}<Notice tone="warning">{tr("commandsPage.noServerRead")}</Notice></PageShell>;
  const { serverId, snippetId, fromRequestId, targets } = firstSearchParams(await searchParams);
  const canRead = sessionHasPermission(session, "command:read");
  const canReadSnippets = sessionHasPermission(session, "snippet:manage");
  const servers = await listCommandTargetOptions(session);
  let initial: CommandDraft = { serverIds: serverId ? [serverId] : [] };
  let notice: string | undefined;
  if (fromRequestId) {
    const detail = canRead ? await getCommandRequestDetailForViewer(session, fromRequestId) : null;
    if (!detail || detail.commandHidden) notice = tr(detail?.commandHidden ? "commandsPage.hidden" : "commandsPage.noRequest");
    else {
      // "Run again on the servers where it failed": the canary stays what it was only when it is among them.
      const again = targets === "failed" ? detail.targets.filter(target => target.status === "FAILED") : detail.targets;
      initial = {
      title: localizeRequestTitle(detail.title, tr), command: commandToWriteAgain(detail.command), reason: detail.reason ?? "",
      // Without a recorded reason, resubmitting a rejection should still start in review mode.
      peerReview: detail.approvalReason === "requested" || (detail.status === "REJECTED" && detail.approvalReason === "unknown"),
      reviewComment: detail.latestApproval?.comment ?? undefined,
      // The service orders by dispatchOrder, id. A missing ordinal zero is not a replacement canary.
      serverIds: again.flatMap(target => target.server ? [target.server.id] : []),
      originalCanaryId: detail.canaryFirst && targets !== "failed" ? detail.targets.find(target => target.dispatchOrder === 0)?.server?.id ?? null : undefined,
      canaryFirst: detail.canaryFirst && targets !== "failed", maxConcurrency: detail.maxConcurrency, stopOnFailure: detail.stopOnFailure,
      };
    }
  } else if (snippetId) {
    const starter = STARTER_SNIPPETS.find(s => s.id === snippetId);
    if (starter) initial = { ...initial, fromSnippet: true, title: tr(starter.titleKey), command: starter.content };
    else {
      try {
        const snippet = canReadSnippets ? await getSnippet(snippetId, snippetViewer(session)) : null;
        if (snippet) initial = { ...initial, fromSnippet: true, title: snippet.title, command: snippet.content };
        else notice = tr("commandsPage.noSnippet");
      } catch (err) { if (!(err instanceof NotFoundError)) throw err; notice = tr("commandsPage.noSnippet"); }
    }
  }
  return <PageShell>{header}{notice && <Notice tone="warning" className="mb-3">{notice}</Notice>}
    <DirectCommandComposer key={JSON.stringify([session.userId, session.currentTeamId, serverId, snippetId, fromRequestId, targets, notice])} servers={servers} initial={initial}
      canAddServers={sessionHasPermission(session, "server:write")}
      allowDirectExecution={sessionHasPermission(session, "command:execute")} canManagePolicy={isGlobalTeamManager(session)} canReadRequests={canRead} canReadSavedSnippets={canReadSnippets} canReadTasks={sessionHasPermission(session, "task:read")} />
  </PageShell>;
}
