"use client";

import { useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { UI_INPUT } from "@/lib/ui/classes";
import { isImeComposition } from "@/lib/ui/keyboard";
import { cn } from "@/lib/ui/cn";
import { PageShell, PageHeader, StatGrid, StatCard, EmptyState, ToggleChip } from "@/components/page-shell";
import { useI18n } from "@/lib/i18n/use-locale";

import { IMAGE_PAGE_SIZE, useImageBedList } from "./use-image-bed-list";
import { useImageBedActions } from "./use-image-bed-actions";
import type { ImageItem } from "./image-bed-types";
import { ImagePreviewModalLazy } from "./image-preview-modal-lazy";
import { ImageBedStatsPanel } from "./image-bed-sections";
import { DeleteImageDialog, ImageGrid, PublishFromStorageModal } from "./image-bed-grid-and-modals";
import { Check, ClipboardList, Folder, HardDrive, ImageIcon, LayoutDashboard, Plus, RefreshCw, Search, Share2, Trash2, User } from "@/components/icons";
import { Pagination } from "@/components/pagination";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { ImageUploadPanel } from "@/components/upload/image-upload-panel";

function ImageBedToolbar({ canWrite, canListAll, list, actions }: {
  canWrite: boolean;
  canListAll: boolean;
  list: ReturnType<typeof useImageBedList>;
  actions: ReturnType<typeof useImageBedActions>;
}) {
  const { t } = useI18n();
  const { showAll, setShowAll } = list;
  const { fetchStats, batchMode, toggleBatchMode } = actions;
  return (
    <div className="mb-5">
      <div className="min-w-0 border-b border-[var(--border)] py-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="ui-title-section">{t("imageBedPage.manage.title")}</h2>
          </div>
          <ActionButton size="sm" variant="outline" onClick={fetchStats}><LayoutDashboard size={16} aria-hidden />{t("imageBedPage.manage.stats")}</ActionButton>
        </div>
        <div className="mt-3 flex flex-wrap gap-2 text-xs">
          {canListAll && <ToggleChip active={showAll} onClick={() => { setShowAll(!showAll); }} ariaLabel={t("imageBedPage.toggle.toggleScope")}>
            <User size={14} aria-hidden />{t("imageBedPage.toggle.allUsers")}
          </ToggleChip>}
          {canWrite && (
            <ToggleChip
              active={batchMode}
              tone="warn"
              onClick={toggleBatchMode}
              ariaLabel={t("imageBedPage.toggle.toggleBatch")}
            >
              {batchMode ? <Check size={14} aria-hidden /> : <ClipboardList size={14} aria-hidden />}{t("imageBedPage.toggle.batchOff")}
            </ToggleChip>
          )}
        </div>
      </div>
    </div>
  );
}

export default function ImageBedPage({ canWrite, canUpload = canWrite, canDelete, canListAll = false, canReadStorage = true }: { canWrite: boolean; canUpload?: boolean; canDelete: boolean; canListAll?: boolean; canReadStorage?: boolean }) {
  const list = useImageBedList();
  const { images, total, page, loading, error: listError, search, setSearch, showAll, showPage } = list;
  const { t } = useI18n();
  const [showUpload, setShowUpload] = useState(false);
  const [showPublishModal, setShowPublishModal] = useState(false);
  const actions = useImageBedActions({ t, search, page, showAll, images, fetchImages: showPage });
  const {
    previewImage,
    setPreviewImage,
    selectedIds,
    showStats,
    setShowStats,
    stats,
    batchMode,
    batchAlbum,
    setBatchAlbum,
    pendingDelete,
    setPendingDelete,
    requestDelete,
    requestBatchDelete,
    confirmDelete,
    runBatchAction,
    batchBusy,
    pendingPublic, setPendingPublic, selectedPrivate,
    toggleSelect,
    selectAll,
    copyLink,
    copyMarkdown,
    copyHTML,
  } = actions;

  const openPublishModal = () => setShowPublishModal(true);
  const publishAndCopy = canWrite ? (image: ImageItem) => setPendingPublic({ images: [image], copy: true }) : undefined;
  const listReady = !loading && listError === null;
  const batchLocked = !listReady || batchBusy || images.length === 0;

  return (
    <PageShell>
      <PageHeader eyebrow={t("imageBedPage.hero.eyebrow")} title={t("imageBedPage.hero.title")} description={t("imageBedPage.hero.description")}>
        {canReadStorage && <ButtonLink variant="secondary" href="/media?type=image"><ImageIcon size={16} aria-hidden />{t("imageBedPage.hero.openMedia")}</ButtonLink>}
        {canWrite && canReadStorage && <ActionButton type="button" onClick={openPublishModal}><HardDrive size={16} aria-hidden />{t("imageBedPage.hero.publishFromStorage")}</ActionButton>}
        {canUpload && <ActionButton type="button" variant="secondary" aria-expanded={showUpload} aria-controls="image-bed-upload" onClick={() => setShowUpload(!showUpload)}><Plus size={16} aria-hidden />{t("imageBedPage.legacy.title")}</ActionButton>}
      </PageHeader>
      <StatGrid cols={3}>
        <StatCard label={t("imageBedPage.stat.total")} value={listReady ? total : "—"} />
        <StatCard label={t("imageBedPage.stat.traceable")} value={listReady ? images.filter((img) => img.storageNodeId && img.relativePath).length : "—"} />
        <StatCard label={t("imageBedPage.stat.publicOnPage")} value={listReady ? images.filter((img) => img.isPublic).length : "—"} />
      </StatGrid>

      <ImageBedToolbar canWrite={canWrite} canListAll={canListAll} list={list} actions={actions} />

      {/* Batch Operations Bar */}
      {batchMode && canWrite && (
        <div
          role="region"
          aria-label={t("imageBedPage.batch.region")}
          data-testid="image-bed-batch-bar"
          data-action-bar=""
          className="sticky bottom-16 z-30 mt-3 md:bottom-3"
          >
          <span className="text-xs text-[var(--text-muted)]">{t("imageBedPage.batch.selected", { count: selectedIds.size })}</span>
          <ActionButton type="button" variant="secondary" onClick={selectAll} disabled={batchLocked}>
            {images.length > 0 && selectedIds.size === images.length ? t("imageBedPage.batch.deselectAll") : t("imageBedPage.batch.selectAll")}
          </ActionButton>
          {canDelete && (
            <ActionButton type="button" variant="danger" onClick={requestBatchDelete} disabled={batchLocked || selectedIds.size === 0}><Trash2 size={16} aria-hidden />{t("imageBedPage.batch.delete")}</ActionButton>
          )}
          <div className="flex items-center gap-1">
            <input type="text" value={batchAlbum} aria-label={t("imageBedPage.batch.albumLabel")} onChange={(e) => setBatchAlbum(e.target.value)} placeholder={t("imageBedPage.batch.albumPlaceholder")} disabled={batchBusy} className={cn(UI_INPUT, "min-h-11 w-28 px-2 py-1 text-xs")} />
            <ActionButton size="sm" type="button" variant="ghost" onClick={() => runBatchAction("moveAlbum")} disabled={batchLocked || selectedIds.size === 0 || !batchAlbum}><Folder size={16} aria-hidden />{t("imageBedPage.batch.move")}</ActionButton>
          </div>
          <ActionButton type="button" variant="secondary" onClick={() => runBatchAction("setPrivate")} disabled={batchLocked || !images.some(image => image.isPublic && selectedIds.has(image.id))}>{t("imageBedPage.batch.setPrivate")}</ActionButton>
          <ActionButton type="button" variant="success" onClick={() => setPendingPublic({ images: selectedPrivate, copy: false })} disabled={batchLocked || !selectedPrivate.length}><Share2 size={16} aria-hidden />{t("imageBedPage.batch.setPublic")}</ActionButton>
        </div>
      )}

      {/* Stats Panel */}
      {showStats && stats && (
        <ImageBedStatsPanel stats={stats} onClose={() => setShowStats(false)} />
      )}

      {/* Hidden rather than unmounted when closed: a queue still going keeps its rows for when it is opened again. */}
      {canUpload && (
        <section id="image-bed-upload" hidden={!showUpload} className="border-b border-[var(--border)] pb-4">
          <ImageUploadPanel onUploaded={() => showPage(1)} />
        </section>
      )}

      {/* Search Filter */}
      <div data-toolbar className="mt-4 flex flex-wrap items-center gap-2">
        <input
          type="search"
          aria-label={t("imageBedPage.search.label")}
          placeholder={t("imageBedPage.search.placeholder")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposition(e)) return;
            if (e.key === "Enter") showPage(1);
          }}
          className={cn(UI_INPUT, "w-full sm:w-80")}
        />
        <ActionButton type="button" variant="secondary" icon={<Search aria-hidden />} onClick={() => showPage(1)}>{t("imageBedPage.search.submit")}</ActionButton>
        {search.trim() ? (
          <ActionButton type="button" variant="ghost" icon={<RefreshCw aria-hidden />} onClick={() => setSearch("")}>{t("imageBedPage.search.reset")}</ActionButton>
        ) : null}
      </div>

      {/* A failed load stays on the page with its reason and a way to try again; one passing toast said neither,
          and a second failure in a row said nothing. */}
      {listError != null ? (
        <Notice tone="danger" className="mt-4" title={t("imageBed.toast.fetchListFailed")} action={{ label: t("common.retry"), onClick: () => showPage(), disabled: loading }}>
          {listError}
        </Notice>
      ) : null}

      {/* The pictures on screen stay until the next answer replaces them. */}
      {images.length === 0 ? (
        // "No images yet" under a failed load would be a statement about images nobody could read.
        loading ? <InlineLoading label={t("imageBedPage.loading")} /> : listError != null ? null : (
          <EmptyState icon={<ImageIcon size={24} aria-hidden />} action={search.trim() ? <ActionButton onClick={() => setSearch("")}>{t("imageBedPage.clearSearch")}</ActionButton> : canWrite && canReadStorage ? <ActionButton onClick={openPublishModal}>{t("imageBedPage.hero.publishFromStorage")}</ActionButton> : undefined}>
            {t(search.trim() ? "imageBedPage.filteredEmpty" : canWrite ? "imageBedPage.empty" : "imageBedPage.readEmpty")}
          </EmptyState>
        )
      ) : (
        <ImageGrid
          images={images}
          loading={loading || batchBusy}
          batchMode={batchMode}
          selectedIds={selectedIds}
          canDelete={canDelete}
          toggleSelect={toggleSelect}
          setPreviewImage={setPreviewImage}
          copyLink={copyLink}
          publishAndCopy={publishAndCopy}
          copyMarkdown={copyMarkdown}
          copyHTML={copyHTML}
          requestDelete={requestDelete}
        />
      )}

      {/* Pagination */}
      {listError === null && <Pagination page={page} pageSize={IMAGE_PAGE_SIZE} totalItems={total} loading={loading} onPageChange={showPage} />}

      {/* Preview Modal — mount the dynamic chunk only when a preview is open */}
      {previewImage && (
        <ImagePreviewModalLazy
          image={previewImage}
          canDelete={canDelete}
          onClose={() => setPreviewImage(null)}
          onCopyLink={copyLink}
          publishAndCopy={publishAndCopy}
          onCopyMarkdown={copyMarkdown}
          onCopyHTML={copyHTML}
          onRequestDelete={requestDelete}
        />
      )}

      {pendingPublic && (
        <ConfirmDialog
          open
          title={t("imageBedPage.batch.publishTitle", { count: pendingPublic.images.length })}
          description={<>
            {t("imageBedPage.batch.publishWarning")}
            <ul className="mt-2 max-h-48 list-disc overflow-auto pl-5 [overflow-wrap:anywhere]">
              {pendingPublic.images.map(image => <li key={image.id}>{image.filename}</li>)}
            </ul>
          </>}
          cancelLabel={t("common.cancel")}
          confirmLabel={t(pendingPublic.copy ? "imageBedPage.copy.publish" : "imageBedPage.batch.confirmPublic")}
          confirmVariant="primary"
          onCancel={() => setPendingPublic(null)}
          onConfirm={() => runBatchAction("setPublic")}
        />
      )}

      {/* Publish from Storage Modal */}
      {showPublishModal && (
        <PublishFromStorageModal
          onClose={() => setShowPublishModal(false)}
          onPublished={() => {
            setShowPublishModal(false);
            showPage(1);
          }}
        />
      )}

      {pendingDelete && (
        <DeleteImageDialog pendingDelete={pendingDelete} confirmDelete={confirmDelete} onClose={() => setPendingDelete(null)} />
      )}

      </PageShell>
  );
}
