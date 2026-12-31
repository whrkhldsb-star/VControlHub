"use client";

import { useState } from "react";
import { ShareDialog, type DownloadShareTarget } from "@/components/storage/file-sharing-dialogs";
import type { DraftIdentity } from "@/lib/http/api-client";
import { EmptyState, ListPanel } from "@/components/page-shell";
import { Download } from "@/components/icons";
import { ActionButton } from "@/components/action-button";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CreateDownloadForm } from "./create-download-form";
import { DownloadTaskRow } from "./downloads-task-row";
import { getStatusLabel, type ServerOption } from "./downloads-shared";
import { DownloadStatistics, DownloadToolbar } from "./downloads-toolbar";
import { useDownloadList, type DownloadList } from "./use-download-list";
import { useDownloadCreation, useDownloadActions, type DownloadActions } from "./use-download-mutations";

export type { ServerOption } from "./downloads-shared";

export function DownloadsClient({ servers, canManage, canManageNode, shareIdentity }: {
  servers: ServerOption[]; canManage: boolean; canManageNode: boolean; shareIdentity?: DraftIdentity;
}) {
  const { t } = useI18n();
  const list = useDownloadList();
  const { tasks, globalStat } = list;
  const creation = useDownloadCreation(servers, list.showCreated);
  const { form, showForm, setShowForm, submitting, batchModeError, formError, handleServerChange, handleSubmit } = creation;
  const actions = useDownloadActions(list);
  const runningCount = tasks.filter((t) => t.status === "RUNNING").length;
  const pendingCount = tasks.filter((t) => t.status === "PENDING").length;

  return (
    <div>

      {/* Quick Stats */}
      {!globalStat && (runningCount > 0 || pendingCount > 0) && (
        <div className="mb-4 flex gap-3 text-xs text-[var(--text-muted)]">
          {runningCount > 0 && <span className="text-[var(--accent)]">{t("downloadsPage.stats.runningCount", { count: runningCount })}</span>}
          {pendingCount > 0 && <span className="text-[var(--warning)]">{t("downloadsPage.stats.pendingCount", { count: pendingCount })}</span>}
        </div>
      )}

      <DownloadToolbar
        filters={list.filters}
        canManage={canManage}
        hasTargets={servers.length > 0}
        showForm={showForm}
        setShowForm={setShowForm}
      />
      {showForm && canManage ? <CreateDownloadForm
        form={form}
        submitting={submitting}
        batchModeError={batchModeError}
        error={formError}
        servers={servers}
        selectedServerId={form.serverId}
        onFormChange={creation.onFormChange}
        onServerChange={handleServerChange}
        onSubmit={handleSubmit}
      /> : null}
      {(globalStat || canManageNode) && (
        <DownloadStatistics
          globalStat={globalStat}
          canManageNode={canManageNode}
          handleGlobalSpeedLimit={actions.handleGlobalSpeedLimit}
        />
      )}
      <DownloadTaskList list={list} actions={actions} canManage={canManage} shareIdentity={shareIdentity} />
    </div>
  );
}

function DownloadTaskList({ list, actions, canManage, shareIdentity }: {
  list: DownloadList;
  actions: DownloadActions;
  canManage: boolean;
  shareIdentity?: DraftIdentity;
}) {
  const { t, locale } = useI18n();
  const [sharing, setSharing] = useState<DownloadShareTarget | null>(null);
  const { filteredTasks, filters: { filter }, loadFailed, loading, loadingMore, nextCursor } = list;
  const { busyActions, downloadingIds, onRowAction, handleDownloadClick, setPendingPurgeTaskId,
    pendingPurgeTaskId, pendingPurgeName } = actions;
  return (
    <>
      {loadFailed && <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void list.retry() }}>{loadFailed}</Notice>}
      <ListPanel
        title={t("downloadsPage.list.title")}
        count={loading ? "…" : filteredTasks.length}
        empty={
          loading ? (
            <InlineLoading label={t("downloadsPage.loading")} />
          ) : filteredTasks.length === 0 && !loadFailed ? (
            <EmptyState icon={<Download size={24} className="text-[var(--text-muted)]" />}>
              {list.filters.taskId ? t("downloadsPage.error.notFound") : filter === "ALL"
                ? t(canManage ? "downloadsPage.empty" : "downloadsPage.emptyReadOnly")
                : t("downloadsPage.emptyFilter", { status: getStatusLabel(t)[filter] ?? "" })}
            </EmptyState>
          ) : undefined
        }
        bodyClassName="!divide-y-0 space-y-0 bg-transparent p-2.5"
      >
        {!loading && filteredTasks.map((task) => (
          <div key={task.id} className="mb-2.5 last:mb-0">
            <DownloadTaskRow
              task={task}
              t={t}
              locale={locale}
              canManage={canManage}
              busyActions={busyActions}
              downloadingIds={downloadingIds}
              onAction={onRowAction}
              onDownloadClick={handleDownloadClick}
              onPendingPurge={setPendingPurgeTaskId}
              onShare={shareIdentity ? setSharing : undefined}
            />
          </div>
        ))}
        {!loading && nextCursor ? (
          <div className="flex justify-center border-t border-[var(--border)] px-4 py-3">
            <ActionButton
              type="button"
              variant="secondary"
              disabled={loadingMore}
              onClick={() => void list.loadMore()}>
              {loadingMore
                ? t("downloadsPage.loadingMore")
                : t("downloadsPage.loadMore")}
            </ActionButton>
          </div>
        ) : null}
      </ListPanel>
      {sharing && shareIdentity && <ShareDialog targets={[sharing]} identity={shareIdentity} onClose={() => setSharing(null)} />}
      <ConfirmDialog
        open={pendingPurgeTaskId !== null}
        title={t("downloadsPage.confirm.purgeTitle")}
        description={t("downloadsPage.confirm.purge", { name: pendingPurgeName })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.confirmDelete")}
        busy={pendingPurgeTaskId ? Boolean(busyActions[`${pendingPurgeTaskId}:purge`]) : false}
        onCancel={() => setPendingPurgeTaskId(null)}
        onConfirm={() => { if (pendingPurgeTaskId) onRowAction(pendingPurgeTaskId, "purge"); }}
      />
    </>
  );
}
