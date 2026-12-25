"use client";

import { EmptyState } from "@/components/page-shell";
import { InlineLoading } from "@/components/ui-primitives";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { DockerContainerCard } from "./docker-container-card";
import { type Container, type ContainerStats } from "./docker-helpers";
import type { ProjectAction } from "./use-docker-page";

export function DockerContainerList({
  canManage,
  emptyAction,
  loading,
  listFailed = false,
  failureReason,
  diagnoseServerId,
  onRetry,
  containers,
  grouped,
  ungrouped,
  t,
  stats,
  busyContainers,
  projectActionLoading,
  handleAction,
  requestAction,
  handleProjectAction,
  fetchLogs,
  requestRemoval,
}: {
  canManage: boolean;
  emptyAction?: React.ReactNode;
  loading: boolean;
  listFailed?: boolean;
  failureReason?: string;
  diagnoseServerId?: string;
  onRetry?: () => void;
  containers: Container[];
  grouped: { project: string; containers: Container[] }[];
  ungrouped: Container[];
  t: (key: string, vars?: Record<string, string | number>) => string;
  stats: Record<string, ContainerStats>;
  busyContainers: ReadonlySet<string>;
  projectActionLoading: string | null;
  handleAction: (container: Container, action: "start" | "stop" | "restart" | "remove") => Promise<void>;
  requestAction: (container: Container, action: "stop" | "restart") => void;
  handleProjectAction: (project: string, action: ProjectAction) => Promise<void>;
  fetchLogs: (id: string) => Promise<void>;
  requestRemoval: (container: Container) => void;
}) {
  const renderContainerCard = (c: Container, options?: { showComposeLabels?: boolean }) => (
    <DockerContainerCard
      key={c.Id}
      canManage={canManage}
      c={c}
      options={options}
      t={t}
      stats={stats}
      busyContainers={busyContainers}
      handleAction={handleAction}
      requestAction={requestAction}
      fetchLogs={fetchLogs}
      requestRemoval={requestRemoval}
    />
  );

  if (loading) {
    return <InlineLoading label={t("dockerPage.loading")} />;
  }
  if (containers.length === 0 && listFailed) {
    // Not "no containers": nothing could be read.
    return (
      <EmptyState
        title={t("dockerPage.listFailed.title")}
        variant="boxed"
        action={<div className="flex flex-wrap justify-center gap-2">
          {diagnoseServerId && <ButtonLink size="sm" href={`/servers?serverId=${encodeURIComponent(diagnoseServerId)}`}>{t("dockerPage.diagnoseServer")}</ButtonLink>}
          {onRetry && <ActionButton size="sm" variant="secondary" onClick={onRetry}>{t("dockerPage.listFailed.retry")}</ActionButton>}
        </div>}
      >
        <span role="alert">{failureReason || t("dockerPage.listFailed.text")}</span>
      </EmptyState>
    );
  }
  if (containers.length === 0) {
    return <EmptyState action={emptyAction} text={t("dockerPage.empty")} variant="boxed" />;
  }
  return (
    <div className="space-y-4">
      {grouped.map((group) => {
        // The project VControlHub itself runs as: taking it down from here would end this very page.
        const holdsSelf = group.containers.some((c) => c.VchControlPlane === "self");
        const controlPlane = group.containers.some((c) => c.VchControlPlane);
        return (
        <section key={group.project} data-card>
          <div className="mb-3 flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <div>
              <h2 className="ui-title-section">{group.project}</h2>
              {controlPlane ? <p className="text-xs font-medium text-[var(--warning)]">{t("dockerPage.controlPlane.projectHint")}</p> : null}
              <p className="text-xs text-[var(--text-muted)]">
                {/* One sentence: the two halves were glued with " ·" and read "3 个容器 ·2/3 运行中". */}
                {t("dockerPage.group.subtitle", { count: group.containers.length, running: group.containers.filter((c) => c.State === "running").length })}
              </p>
            </div>
            {canManage && <div className="flex flex-wrap items-center gap-2" aria-label={t("dockerPage.project.actions")}>
              {(
                [
                  ["ps","dockerPage.project.ps","ghost"],
                  ["up","dockerPage.project.up","secondary"],
                  ["start","dockerPage.project.start","secondary"],
                  ["stop","dockerPage.project.stop","secondary"],
                  ["restart","dockerPage.project.restart","secondary"],
                  ["down","dockerPage.project.down","danger"],
                ] as const
              ).map(([action, labelKey, variant]) => {
                const busyKey = `${group.project}:${action}`;
                const busy = projectActionLoading === busyKey;
                const selfBlocked = holdsSelf && (action === "stop" || action === "down");
                return (
                  <ActionButton size="sm" variant={variant}
                    key={action}
                    onClick={() => void handleProjectAction(group.project, action)}
                    blockedReason={selfBlocked ? t("dockerPage.controlPlane.selfBlocked") : undefined}
                    disabled={projectActionLoading !== null}>
                    {busy ? t("dockerPage.project.busy") : t(labelKey)}
                  </ActionButton>
                );
              })}
            </div>}
          </div>
          <div className="space-y-3">
            {group.containers.map((c) => renderContainerCard(c, { showComposeLabels: true }))}
          </div>
        </section>
        );
      })}

      {ungrouped.length > 0 && (
        <section data-card>
          <h2 className="ui-title-section mb-3">{t("dockerPage.ungrouped.title")}</h2>
          <div className="space-y-3">
            {ungrouped.map((c) => renderContainerCard(c))}
          </div>
        </section>
      )}
    </div>
  );
}
