import { Toolbar, SurfacePanel } from "@/components/page-shell";
import { Plus } from "@/components/icons";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Chip, Notice } from "@/components/ui-primitives";
import { getCategories, getStatusLabel, formatSpeed, type GlobalStat } from "./downloads-shared";
import type { DownloadList } from "./use-download-list";

type ToolbarProps = {
  filters: DownloadList["filters"];
  canManage: boolean;
  hasTargets: boolean;
  showForm: boolean;
  setShowForm: (show: boolean) => void;
};

export function DownloadToolbar({ filters, canManage, hasTargets, showForm, setShowForm }: ToolbarProps) {
  const { t } = useI18n();
  const { filter, categoryFilter, setFilter, setCategoryFilter } = filters;
  const categories = getCategories(t);
  return (
    <Toolbar className="mb-5 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex flex-wrap items-center gap-2">
        {filters.taskId ? (
          <Chip selected onClick={() => setFilter(filter)}>{t("downloadsPage.filter.clearTask")}</Chip>
        ) : null}
        {["ALL", "PENDING", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"].map((f) => (
          <Chip key={f} selected={filter === f && (!filters.taskId || f !== "ALL")} onClick={() => setFilter(f)}>
            {f === "ALL" ? t("downloadsPage.filter.all") : getStatusLabel(t)[f]}
          </Chip>
        ))}
        <div className="h-4 w-px bg-[var(--border)]" />
        {categories.map((c) => (
          <Chip key={c.value} selected={categoryFilter === c.value} onClick={() => setCategoryFilter(categoryFilter === c.value ? null : c.value)}>
            {c.label}
          </Chip>
        ))}
      </div>
      {canManage && hasTargets ? (
        <ActionButton
          variant={showForm ? "secondary" : "primary"}
          icon={showForm ? undefined : <Plus size={16} aria-hidden />}
          onClick={() => setShowForm(!showForm)}
        >
          {showForm ? t("downloadsPage.form.cancelLabel") : t("downloadsPage.form.createLabel")}
        </ActionButton>
      ) : canManage ? (
        <Notice tone="warning" compact>
          <span className="flex flex-wrap items-center gap-2">
            {t("downloadsPage.form.noTarget")}
            <ButtonLink href="/servers" size="xs" variant="secondary">{t("downloadsPage.form.noTargetAction")}</ButtonLink>
          </span>
        </Notice>
      ) : null}
    </Toolbar>
  );
}

export function DownloadStatistics({ globalStat, canManageNode, handleGlobalSpeedLimit }: {
  globalStat: GlobalStat;
  canManageNode: boolean;
  handleGlobalSpeedLimit: (kb: number) => void;
}) {
  const { t } = useI18n();
  return (
    <SurfacePanel className="mb-5" title={t("downloadsPage.stats.globalSpeed")}>
      <div className="flex flex-wrap items-center gap-5 text-sm">
        {globalStat && <>
          <div>
            <span className="text-[var(--text-muted)]">{t("downloadsPage.stats.globalSpeed")}</span>
            <span className="ml-2 font-mono font-semibold text-[var(--accent)]">{formatSpeed(globalStat.downloadSpeed)}</span>
          </div>
          <div>
            <span className="text-[var(--text-muted)]">{t("downloadsPage.stats.active")}</span>
            <span className="ml-2 font-medium text-[var(--text-primary)]">{globalStat.numActive}</span>
          </div>
          <div>
            <span className="text-[var(--text-muted)]">{t("downloadsPage.stats.pending")}</span>
            <span className="ml-2 text-[var(--warning)]">{globalStat.numWaiting}</span>
          </div>
        </>}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span className="text-xs text-[var(--text-muted)]">{t("downloadsPage.stats.globalLimit")}</span>
          {canManageNode ? [0, 1024, 5120, 10240].map((kb) => (
            <Chip key={kb} onClick={() => handleGlobalSpeedLimit(kb)}>
              {kb === 0 ? t("downloadsPage.stats.unlimited") : `${kb >= 1024 ? (kb / 1024) + "M" : kb + "K"}`}
            </Chip>
          )) : <span className="text-xs text-[var(--text-muted)]">{t("downloadsPage.stats.needPermission")}</span>}
        </div>
      </div>
    </SurfacePanel>
  );
}
