"use client";

/**
 * DockerPage — orchestration shell.
 *
 * Split (pure move):
 *   - use-docker-page.ts        → all state + actions + polling effects
 *   - docker-container-card.tsx → single container card (badges, stats, actions)
 *   - docker-container-list.tsx → grouped/ungrouped list + project actions
 *   - docker-dialogs.tsx        → removal confirm dialog + logs dialog
 */

import { RefreshCw } from "@/components/icons";
import { EmptyState, PageShell, PageHeader, Toolbar } from "@/components/page-shell";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { getRefreshIntervalLabel } from "@/lib/preferences/refresh-interval";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { FormField, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { DockerResourcesPanel } from "./docker-resources-panel";
import { DockerContainerList } from "./docker-container-list";
import { DockerDisruptionDialog, DockerRemovalDialog, DockerLogsDialog } from "./docker-dialogs";
import { getContainerName } from "./docker-helpers";
import { useDockerPage } from "./use-docker-page";

function DockerDialogs({ docker }: { docker: ReturnType<typeof useDockerPage> }) {
  const { t } = useI18n();
  const {
    pendingRemoval, dialogError, busyContainers, removeCancelButtonRef, closeRemovalDialog, confirmRemoval,
    pendingDisruption, projectActionLoading, cancelDisruption, confirmDisruption, pendingProjectDown,
    setPendingProjectDown, confirmProjectDown, projectStatus, setProjectStatus, logsId, containers,
    logTail, fetchLogs, logs, logsCloseButtonRef, closeLogsDialog,
  } = docker;
  return (
    <>
      <DockerRemovalDialog
        pendingRemoval={pendingRemoval} error={dialogError}
        t={t}
        busyContainers={busyContainers}
        removeCancelButtonRef={removeCancelButtonRef}
        closeRemovalDialog={closeRemovalDialog}
        confirmRemoval={confirmRemoval}
      />

      <DockerDisruptionDialog
        pending={pendingDisruption} error={dialogError}
        t={t}
        busy={pendingDisruption !== null && (pendingDisruption.kind === "container"
          ? busyContainers.has(pendingDisruption.container.Id)
          : projectActionLoading === `${pendingDisruption.project}:${pendingDisruption.action}`)}
        onCancel={cancelDisruption}
        onConfirm={confirmDisruption}
      />

      <ConfirmDialog
        open={pendingProjectDown !== null} error={dialogError}
        title={t("dockerPage.project.downTitle")}
        description={t("dockerPage.project.downConfirm", { project: pendingProjectDown ?? "" })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("dockerPage.project.downConfirmBtn")}
        onCancel={() => setPendingProjectDown(null)}
        onConfirm={confirmProjectDown}
        busy={pendingProjectDown !== null && projectActionLoading === `${pendingProjectDown}:down`}
        closeOnBackdrop={false}
      />

      {projectStatus && (
        <Dialog
          open
          size="xl"
          title={`${projectStatus.project} · ${t("dockerPage.project.ps")}`}
          closeLabel={t("common.close")}
          onClose={() => setProjectStatus(null)}
        >
          <pre data-inset className="max-h-[65vh] overflow-auto p-3 font-mono text-xs">{projectStatus.output}</pre>
        </Dialog>
      )}
      <DockerLogsDialog
        logsId={logsId} name={containers.filter(c => c.Id === logsId).map(c => getContainerName(t, c))[0]} tail={logTail} fetchLogs={fetchLogs}
        logs={logs}
        t={t}
        logsCloseButtonRef={logsCloseButtonRef}
        closeLogsDialog={closeLogsDialog}
      />
    </>
  );
}

export default function DockerPage({
  initialServers,
  canReadDeployments = false,
  canManageHubHost = true,
  noTargetReason,
}: {
  initialServers: { id: string; name: string; host: string; canInstall?: boolean }[];
  canReadDeployments?: boolean;
  canManageHubHost?: boolean;
  /** Why an account without the hub host has no target: no enabled Linux server to see, or no access to one. */
  noTargetReason?: "noLinux" | "noAccess";
}) {
  const { t } = useI18n();
  const docker = useDockerPage(initialServers, canManageHubHost);
  const {
    containers, loading, setLoading, error, listFailed, sshFailed, clearError, busyContainers, requestContainerAction,
    projectActionLoading, stats, statsAutoRefresh, setStatsAutoRefresh, refreshIntervalSeconds, dockerScope,
    invalidTarget, serverList, selectedServerId, setSelectedServerId, grouped, ungrouped, fetchContainers,
    handleAction, requestRemoval, handleProjectAction, fetchLogs, fetchStats, runningContainers, projectCount,
  } = docker;

  const refreshLabel = getRefreshIntervalLabel(refreshIntervalSeconds, t);
  const defaultSocket = t("dockerPage.scope.defaultSocket");
  const socketPath = dockerScope?.socketPath ?? defaultSocket;
  // The server's scope descriptor carries English-only copy; localize on the
  // client by scope kind so the warning matches the UI language.
  const scopeWarning = !selectedServerId
    ? t("dockerPage.scope.warning")
    : t("dockerPage.scope.remoteWarning", { name: serverList.find(s => s.id === selectedServerId)?.name ?? "" });
  const scopeSocketText = t("dockerPage.scope.socket", { path: socketPath });
  const canInstall = selectedServerId ? initialServers.some(s => s.id === selectedServerId && s.canInstall) : canManageHubHost;
  const header = <PageHeader eyebrow={t("dockerPage.eyebrow")} title={t("dockerPage.title")} description={t(canManageHubHost ? "dockerPage.desc" : "dockerPage.descCustomer")}><ButtonLink href="/quick-services" variant="secondary">{t("qsPage.title")}</ButtonLink></PageHeader>;

  // Nothing to pick and no hub host: one statement of what is missing, not the hub host's socket, a list that
  // "could not load" and refresh buttons for it.
  if (!canManageHubHost && serverList.length === 0) {
    return (
      <PageShell>
        {header}
        <EmptyState variant="boxed" title={t("dockerPage.error.noTargets")} text={noTargetReason ? t(`dockerPage.noTargets.${noTargetReason}`) : undefined} />
      </PageShell>
    );
  }

  return (
    <PageShell>
      {header}

      {/* Target selector (remote Docker management) and list controls share one row. */}
      <Toolbar className="items-end justify-between gap-3">
        {!invalidTarget && <p className="basis-full text-xs text-[var(--text-muted)]"><span role="heading" aria-level={2}>{t("dockerPage.scope.title")}</span> · {scopeWarning} · {scopeSocketText}</p>}
        <div className="flex min-w-0 flex-wrap items-end gap-3">
          {(serverList.length > 0 || invalidTarget) && (
            <FormField label={t("dockerPage.scope.serverSelect")} htmlFor="docker-server-select" className="min-w-64">
              <select
                id="docker-server-select"
                value={selectedServerId}
                onChange={(e) => setSelectedServerId(e.target.value)}
                className={UI_INPUT}
              >
                {/* The hub host's daemon runs the shared platform; the API refuses
                    it to anyone without platform-manager rights, so do not offer it. */}
                {invalidTarget && <option disabled value={selectedServerId}>{t("dockerPage.invalidTarget")}</option>}
                {canManageHubHost && <option value="">{t("dockerPage.scope.hubHost")}</option>}
                {serverList.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} ({s.host})</option>
                ))}
              </select>
            </FormField>
          )}
          {selectedServerId && <StatusBadge tone="accent">{t("dockerPage.scope.remoteActive")}</StatusBadge>}
          {/* Counts of a list that did not load would read "0 groups · 0 containers". */}
          {listFailed ? null : (
            <p className="pb-2 text-xs text-[var(--text-muted)]">
              {t("dockerPage.toolbar.groupCount", { count: projectCount })} · {t("dockerPage.toolbar.ungroupedCount", { count: ungrouped.length })}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton
            size="sm"
            variant={statsAutoRefresh ? "outline" : "ghost"}
            aria-pressed={statsAutoRefresh}
            onClick={() => setStatsAutoRefresh((v) => !v)}
            disabled={refreshIntervalSeconds <= 0 || runningContainers.length === 0}
          >
            {statsAutoRefresh
              ? t("dockerPage.autoRefreshOn", { label: refreshLabel })
              : refreshIntervalSeconds <= 0
                ? t("dockerPage.autoRefreshOff")
                : t("dockerPage.autoRefreshPaused", { label: refreshLabel })}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="secondary"
            disabled={!runningContainers.length}
            onClick={() => {
              for (const container of runningContainers) void fetchStats(container.Id);
            }}
          >
            {t("dockerPage.refresh.stats")}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="secondary"
            icon={<RefreshCw size={14} aria-hidden />}
            onClick={() => {
              setLoading(true);
              void fetchContainers();
            }}
          >
            {t("dockerPage.refresh.list")}
          </ActionButton>
        </div>
      </Toolbar>

      {error && containers.length > 0 && (
        <Notice tone="danger" className="mb-4" onDismiss={clearError} dismissLabel={t("common.close")}>
          {error}
          {sshFailed && <ButtonLink href={`/servers?serverId=${encodeURIComponent(selectedServerId)}`}>{t("dockerPage.diagnoseServer")}</ButtonLink>}
        </Notice>
      )}

      <DockerContainerList
        canManage={canInstall}
        emptyAction={canInstall ? <ButtonLink href={selectedServerId ? `/quick-services?server=${encodeURIComponent(selectedServerId)}` : "/quick-services"}>{t("dockerPage.browseServices")}</ButtonLink> : canReadDeployments ? <ButtonLink href="/deployments">{t("dockerPage.deployments")}</ButtonLink> : undefined}
        loading={loading}
        listFailed={listFailed}
        failureReason={error}
        diagnoseServerId={sshFailed ? selectedServerId : undefined}
        onRetry={() => {
          setLoading(true);
          void fetchContainers();
        }}
        containers={containers}
        grouped={grouped}
        ungrouped={ungrouped}
        t={t}
        stats={stats}
        busyContainers={busyContainers}
        projectActionLoading={projectActionLoading}
        handleAction={handleAction}
        requestAction={requestContainerAction}
        handleProjectAction={handleProjectAction}
        fetchLogs={fetchLogs}
        requestRemoval={requestRemoval}
      />

      {/* Without a target (an account with no server to manage) there is nothing to list: the panel would ask
          for the hub host's networks and volumes, which such an account is refused. A target whose containers
          could not be read has no networks or volumes to show either: the panel said "no networks". */}
      {(selectedServerId || canManageHubHost) && !invalidTarget && !listFailed ? (
        <div className="mt-6">
          <DockerResourcesPanel canManage={canInstall} serverId={selectedServerId} serverLabel={serverList.find((server) => server.id === selectedServerId)?.name} />
        </div>
      ) : null}

      <DockerDialogs docker={docker} />
    </PageShell>
  );
}
