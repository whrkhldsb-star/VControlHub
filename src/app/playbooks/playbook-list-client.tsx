"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useRouter } from "next/navigation";
import { EmptyState, ListPanel, PageHeader, SurfacePanel, Toolbar } from "@/components/page-shell";
import { File as FileIcon, Plus } from "@/components/icons";
import type { PlaybookRunDto as RunSummary } from "@/lib/playbook/run-dto";
import { isActiveRunStatus, type SerializedPlaybook, type ServerOption } from "./playbook-types";
import dynamic from "next/dynamic";
import { PanelLoading, retryPanel } from "@/components/lazy-panel";
import { PlaybookCard } from "./playbook-card";
import { PlaybookDeleteDialog } from "./playbook-delete-dialog";
import { usePlaybookActions } from "./use-playbook-actions";
import { usePlaybookRunPolling } from "./use-playbook-run-polling";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { PageGuide } from "@/components/page-guide";
import { PaginatedList } from "@/components/paginated-list";
import { Notice } from "@/components/ui-primitives";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

const loadEditor = () => import("./playbook-form").then(module => module.PlaybookForm);
const PlaybookForm = dynamic(() => loadEditor().catch(() => retryPanel(loadEditor)), { loading: PanelLoading });

/** The element id of a playbook's card: a search link (`?highlight=<id>`) scrolls to it. */
export function playbookCardId(playbookId: string): string {
  return `playbook-${playbookId}`;
}

/**
 * The playbooks the list shows for a search: those whose name or description holds it, the one a link points at
 * first (so it is on the first page of the list whatever its place).
 */
export function visiblePlaybooks<T extends { id: string; name: string; description?: string | null }>(
  playbooks: T[],
  searchQuery: string,
  highlightId: string,
): T[] {
  const needle = searchQuery.trim().toLowerCase();
  const matching = needle
    ? playbooks.filter((pb) => pb.name.toLowerCase().includes(needle) || (pb.description ?? "").toLowerCase().includes(needle))
    : playbooks;
  const linked = highlightId ? matching.find((pb) => pb.id === highlightId) : undefined;
  return linked ? [linked, ...matching.filter((pb) => pb !== linked)] : matching;
}

type Props = {
  /** Page header; rendered here so the create command sits in its actions. */
  header?: { eyebrow?: string; title: string; description?: string };
  playbooks: SerializedPlaybook[];
  runsByPlaybook: Record<string, RunSummary[]>;
  servers: ServerOption[];
  canManage: boolean;
  canRun: boolean;
  canReadCommands?: boolean;
  canManageAlerts?: boolean;
};

export function PlaybookListClient({
  header,
  playbooks: initial,
  runsByPlaybook: initialRuns,
  servers,
  canManage,
  canRun,
  canReadCommands = false,
  canManageAlerts = false,
}: Props) {
  const { t } = useI18n();
  const router = useRouter();
  const playbooks = initial;
  const [runsByPlaybook, setRunsByPlaybook] = useState(initialRuns);
  const [shownRuns, setShownRuns] = useState(initialRuns);
  if (shownRuns !== initialRuns) {
    setShownRuns(initialRuns);
    setRunsByPlaybook(initialRuns);
  }
  const [showCreate, setShowCreate] = useState(false);
  // The playbook whose changes the form holds; null while it makes a new one.
  const [editing, setEditing] = useState<SerializedPlaybook | null>(null);
  const origin = useRef<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<SerializedPlaybook | null>(null);
  const [pendingRun, setPendingRun] = useState<SerializedPlaybook | null>(null);
  const [pendingCancel, setPendingCancel] = useState<{ playbook: SerializedPlaybook; run: RunSummary } | null>(null);
  // The search box and the playbook a search link points at (`?q=…&highlight=<id>`) live in the address: the
  // global search opens the list filtered to its hit, scrolled to it and marked.
  const { state: listQuery, patch: patchListQuery } = useUrlQueryState({ q: "", highlight: "" });
  const searchQuery = listQuery.q;
  const highlightId = listQuery.highlight;
  const setSearchQuery = useCallback((value: string) => patchListQuery({ q: value, highlight: "" }), [patchListQuery]);

  const filteredPlaybooks = useMemo(
    () => visiblePlaybooks(playbooks, searchQuery, highlightId),
    [playbooks, searchQuery, highlightId],
  );
  const highlightedId = highlightId && playbooks.some((pb) => pb.id === highlightId) ? highlightId : null;
  // Once per link: a refresh of the list must not pull the page back to the card.
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!highlightedId || scrolledTo.current === highlightedId) return;
    scrolledTo.current = highlightedId;
    document.getElementById(playbookCardId(highlightedId))?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }, [highlightedId]);

  const refreshRuns = useCallback(async (playbookId: string) => {
    const data = await api.get<{ runs: RunSummary[] }>(`/api/playbooks/${playbookId}/runs`);
    setRunsByPlaybook((prev) => ({ ...prev, [playbookId]: data.runs ?? [] }));
    return data.runs ?? [];
  }, []);

  const refresh = useCallback(async () => router.refresh(), [router]);

  const { startRunPolling, clearRunPolling } = usePlaybookRunPolling(refreshRuns);
  const { busyAction, startedRuns, deleteError, setDeleteError, handleTrigger, handleCancelRun, handleClaim, handleToggle, handleDelete } =
    usePlaybookActions({ setRunsByPlaybook, startRunPolling, clearRunPolling, refreshRuns, refresh, setPendingDelete });

  // Runs the page finds under way (a schedule, an alert or another tab started them) are followed like its own.
  useEffect(() => {
    for (const [playbookId, runs] of Object.entries(initialRuns)) {
      for (const run of runs) if (isActiveRunStatus(run.status)) startRunPolling(playbookId, run.id, run.dryRun ? "dry-run" : "run");
    }
  }, [initialRuns, startRunPolling]);

  const requestCancelRun = useCallback((playbook: SerializedPlaybook, run: RunSummary) => {
    setPendingCancel({ playbook, run });
  }, []);

  const handleEdit = useCallback((target: SerializedPlaybook) => {
    origin.current = `playbook-actions-${target.id}`;
    setEditing(target);
    setShowCreate(true);
  }, []);

  const openNew = (id: string) => { origin.current = id; setShowCreate(true); };
  useEffect(() => {
    if (!showCreate && origin.current) {
      (document.getElementById(origin.current) ?? document.getElementById("new-playbook") ?? document.getElementById("empty-new-playbook"))?.focus();
      origin.current = null;
    }
  }, [showCreate]);

  return (
    <div className="space-y-6">
      {header ? (
        <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description} className="">
          {canReadCommands ? (
            <ButtonLink href="/scheduled-tasks" size="sm" variant="secondary">
              {t("playbooksPage.openScheduledTasks")}
            </ButtonLink>
          ) : null}
          {canManage && !showCreate ? (
            <ActionButton id="new-playbook" icon={<Plus size={16} aria-hidden />} onClick={() => openNew("new-playbook")}>
              {t("playbooksPage.action.create")}
            </ActionButton>
          ) : null}
        </PageHeader>
      ) : null}
      <PageGuide
        title={t("playbooksPage.guide.title")}
        summary={t("playbooksPage.guide.summary")}
        steps={[
          t("playbooksPage.guide.step1"),
          t("playbooksPage.guide.step2"),
          t("playbooksPage.guide.step3"),
        ]}
        links={[
          ...(canReadCommands ? [{ label: t("playbooksPage.openScheduledTasks"), href: "/scheduled-tasks" }] : []),
          ...(canManageAlerts ? [{ label: t("playbooksPage.openAlertRules"), href: "/alert-rules" }] : []),
        ]}
      />

      {showCreate && (
        <div className="scroll-mt-24">
          <SurfacePanel title={editing ? t("playbooksPage.editForm.title", { name: editing.name }) : t("playbooksPage.action.create")}>
            {/* Keyed by what is edited: opening another playbook starts from its own values. */}
            <PlaybookForm
              key={editing?.id ?? "new"}
              playbook={editing ?? undefined}
              servers={servers}
              canRun={canRun}
              onSaved={() => {
                if (!editing) origin.current = "new-playbook";
                return refresh();
              }}
              onClose={() => { setShowCreate(false); setEditing(null); }}
            />
          </SurfacePanel>
        </div>
      )}

      {highlightId && !highlightedId ? (
        // The link outlived its playbook (deleted, or another customer's): said, instead of a list without it.
        <Notice
          tone="info"
          data-testid="playbook-highlight-missing"
          onDismiss={() => patchListQuery({ highlight: "" })}
          dismissLabel={t("common.close")}
        >
          {t("playbooksPage.highlight.missing")}
        </Notice>
      ) : null}

      {playbooks.length > 0 ? (
        <Toolbar>
          <label htmlFor="playbooks-search" className="sr-only">{t("common.search")}</label>
          <input
            id="playbooks-search"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t("playbooksPage.searchPlaceholder")}
            className={cn(UI_INPUT, "w-full sm:w-80")}
          />
          {searchQuery ? (
            <ActionButton size="sm" variant="ghost" onClick={() => setSearchQuery("")}>
              {t("common.clearSearch")}
            </ActionButton>
          ) : null}
        </Toolbar>
      ) : null}

      <ListPanel
        title={t("playbooksPage.list.title")}
        count={filteredPlaybooks.length}
        empty={
          playbooks.length === 0 ? (
            <EmptyState
              icon={<FileIcon size={24} />}
              title={t("playbooksPage.empty")}
              text={t("playbooksPage.emptyHint")}
              action={canManage && !showCreate ? (
                <ActionButton id="empty-new-playbook" size="sm" variant="primary" onClick={() => openNew("empty-new-playbook")}>
                  {t("playbooksPage.action.create")}
                </ActionButton>
              ) : undefined}
            />
          ) : filteredPlaybooks.length === 0 ? (
            <EmptyState
              title={t("common.noMatches")}
              action={
                <ActionButton size="sm" variant="secondary" onClick={() => setSearchQuery("")}>
                  {t("common.clearSearch")}
                </ActionButton>
              }
            />
          ) : undefined
        }
        bodyClassName={filteredPlaybooks.length === 0 ? undefined : "!divide-y-0 space-y-0 bg-transparent p-3"}
      >
        <PaginatedList pageSize={20} resetKey={searchQuery}>
          {filteredPlaybooks.map((playbook) => (
            <div
              key={playbook.id}
              id={playbookCardId(playbook.id)}
              data-highlighted={playbook.id === highlightedId ? "" : undefined}
              className={cn("mb-3 scroll-mt-24 rounded-[var(--radius-card)] last:mb-0", playbook.id === highlightedId && "ring-2 ring-[var(--accent)]")}
            >
              <PlaybookCard
                playbook={playbook}
                runs={runsByPlaybook[playbook.id]}
                openRunId={startedRuns[playbook.id]}
                canRun={canRun}
                canManage={canManage}
                canReadCommands={canReadCommands}
                busyAction={busyAction}
                onCancelRun={requestCancelRun}
                onTrigger={(id, kind) => {
                  if (kind === "run") {
                    const target = playbooks.find((item) => item.id === id) ?? null;
                    setPendingRun(target);
                    return;
                  }
                  void handleTrigger(id, kind);
                }}
                onToggle={handleToggle}
                onClaim={handleClaim}
                onEdit={handleEdit}
                editDisabled={showCreate}
                onDelete={(target) => { setDeleteError(null); setPendingDelete(target); }}
              />
            </div>
          ))}
        </PaginatedList>
      </ListPanel>

      <ConfirmDialog
        open={pendingRun !== null}
        title={t("playbooksPage.runConfirm.title", { name: pendingRun?.name ?? "" })}
        description={pendingRun ? <>
          {t("playbooksPage.runConfirm.desc", { name: pendingRun.name, count: pendingRun.steps.length })}
          {runsByPlaybook[pendingRun.id]?.some((run) => isActiveRunStatus(run.status)) ? <strong className="mt-2 block">{t("playbooksPage.runConfirm.beside")}</strong> : null}
        </> : undefined}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("playbooksPage.action.run")}
        confirmVariant="primary"
        busy={pendingRun ? busyAction === `run:${pendingRun.id}` : false}
        onCancel={() => setPendingRun(null)}
        onConfirm={() => {
          if (!pendingRun) return;
          const targetId = pendingRun.id;
          setPendingRun(null);
          void handleTrigger(targetId, "run");
        }}
      />

      <ConfirmDialog
        open={pendingCancel !== null}
        title={t("playbooksPage.stopConfirm.title", { name: pendingCancel?.playbook.name ?? "" })}
        description={t("playbooksPage.stopConfirm.desc")}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("playbooksPage.action.stopRun")}
        confirmVariant="danger-solid"
        busy={pendingCancel ? busyAction === `cancel-run:${pendingCancel.run.id}` : false}
        onCancel={() => setPendingCancel(null)}
        onConfirm={() => {
          if (!pendingCancel) return;
          const target = pendingCancel;
          setPendingCancel(null);
          void handleCancelRun(target.playbook, target.run);
        }}
      />

      <PlaybookDeleteDialog
        playbook={pendingDelete}
        busy={pendingDelete ? busyAction === `delete:${pendingDelete.id}` : false}
        error={deleteError}
        onCancel={() => { setPendingDelete(null); setDeleteError(null); }}
        onConfirm={() => pendingDelete && handleDelete(pendingDelete)}
      />
    </div>
  );
}
