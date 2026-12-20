"use client";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { UI_INPUT } from "@/lib/ui/classes";
import { isImeComposition } from "@/lib/ui/keyboard";
import { cn } from "@/lib/ui/cn";
import { PageShell, PageHeader, StatGrid, StatCard, EmptyState, ToggleChip } from "@/components/page-shell";
import { useI18n } from "@/lib/i18n/use-locale";

import { useImageBedList } from "./use-image-bed-list";
import { useImageBedActions } from "./use-image-bed-actions";
import type { ImageItem } from "./image-bed-types";
import { ImagePreviewModalLazy } from "./image-preview-modal-lazy";
import { ImageBedStatsPanel, UploadProgressPanel } from "./image-bed-sections";
import { formatImageDate, formatImageSize, formatPublishSource } from "./image-bed-format";
import { DeleteImageDialog, ImageGrid, PublishFromStorageModal } from "./image-bed-grid-and-modals";
import { Check, ClipboardList, Folder, HardDrive, ImageIcon, LayoutDashboard, Plus, RefreshCw, Search, Share2, Trash2, User } from "@/components/icons";
import { Pagination } from "@/components/pagination";
import { FormField, InlineLoading, Notice } from "@/components/ui-primitives";
import { describeFailure } from "@/lib/http/error-message";

export default function ImageBedPage({ canWrite, canUpload = canWrite, canDelete, canListAll = false, canReadStorage = true }: { canWrite: boolean; canUpload?: boolean; canDelete: boolean; canListAll?: boolean; canReadStorage?: boolean }) {
	const {
		images,
		total,
		page,
		loading,
		error: listError,
		search,
		showAll,
		fetchImages,
		setSearch,
		setShowAll,
	} = useImageBedList({ canWrite });
	const { t, locale } = useI18n();
	const refreshImages = (nextPage = 1, query = search) => fetchImages(nextPage, query).catch(() => {
		// The list hook keeps what it failed with (`listError`); the notice above the grid shows it.
	});
	const {
		uploading,
		dragOver,
		setDragOver,
		previewImage,
		setPreviewImage,
		selectedIds,
		showStats,
		setShowStats,
		stats,
		batchMode,
		batchAlbum,
		setBatchAlbum,
		showPublishModal,
		setShowPublishModal,
		deleting,
		showLegacyUpload,
		setShowLegacyUpload,
		storageNodes: uploadNodes,
		publishNodes,
		morePublishNodes, moreUploadNodes,
		uploadForm,
		setUploadForm,
		publishForm,
		setPublishForm,
		uploadProgress,
		pendingDelete,
		setPendingDelete,
		fileInputRef,
		fetchStats,
		fetchStorageNodes,
		handleUpload,
		requestDelete,
		requestBatchDelete,
		confirmDelete,
		runBatchAction,
		handlePublishFromStorage,
		batchBusy,
		pendingPublic, setPendingPublic, selectedPrivate,
		publishing,
		toggleSelect,
		selectAll,
		toggleBatchMode,
		copyLink,
		copyMarkdown,
		copyHTML,
		openPublishModal,
	} = useImageBedActions({ t, search, page, showAll, images, fetchImages: refreshImages });

	const formatSize = formatImageSize;
	const formatDate = (iso: string) => formatImageDate(iso, locale);
	const formatSource = (img: ImageItem) => formatPublishSource(img, t);
	const publishAndCopy = canWrite ? (image: ImageItem) => setPendingPublic({ images: [image], copy: true }) : undefined;

	return (
		<PageShell>
			<PageHeader eyebrow={t("imageBedPage.hero.eyebrow")} title={t("imageBedPage.hero.title")} description={t("imageBedPage.hero.description")}>
				{canReadStorage && <ButtonLink variant="secondary" href="/media?type=image"><ImageIcon size={16} aria-hidden />{t("imageBedPage.hero.openMedia")}</ButtonLink>}
				{canWrite && canReadStorage && <ActionButton type="button" onClick={openPublishModal}><HardDrive size={16} aria-hidden />{t("imageBedPage.hero.publishFromStorage")}</ActionButton>}
				{canUpload && <ActionButton type="button" variant="secondary" aria-expanded={showLegacyUpload} aria-controls="image-bed-upload" onClick={() => { if (!showLegacyUpload) void fetchStorageNodes(false); setShowLegacyUpload(!showLegacyUpload); }}><Plus size={16} aria-hidden />{t("imageBedPage.legacy.title")}</ActionButton>}
			</PageHeader>
			<StatGrid cols={3}>
				<StatCard label={t("imageBedPage.stat.total")} value={total} />
				<StatCard label={t("imageBedPage.stat.traceable")} value={images.filter((img) => img.storageNodeId && img.relativePath).length} />
				<StatCard label={t("imageBedPage.stat.publicOnPage")} value={images.filter((img) => img.isPublic).length} />
			</StatGrid>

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
					<ActionButton type="button" variant="secondary" onClick={selectAll}>
						{selectedIds.size === images.length ? t("imageBedPage.batch.deselectAll") : t("imageBedPage.batch.selectAll")}
					</ActionButton>
					{canDelete && (
						<ActionButton type="button" variant="danger" onClick={requestBatchDelete} disabled={batchBusy || selectedIds.size === 0}><Trash2 size={16} aria-hidden />{t("imageBedPage.batch.delete")}</ActionButton>
					)}
					<div className="flex items-center gap-1">
						<input type="text" value={batchAlbum} aria-label={t("imageBedPage.batch.albumLabel")} onChange={(e) => setBatchAlbum(e.target.value)} placeholder={t("imageBedPage.batch.albumPlaceholder")} disabled={batchBusy} className={cn(UI_INPUT, "min-h-11 w-28 px-2 py-1 text-xs")} />
						<ActionButton size="sm" type="button" variant="ghost" onClick={() => runBatchAction("moveAlbum")} disabled={batchBusy || selectedIds.size === 0 || !batchAlbum}><Folder size={16} aria-hidden />{t("imageBedPage.batch.move")}</ActionButton>
					</div>
					<ActionButton type="button" variant="secondary" onClick={() => runBatchAction("setPrivate")} disabled={batchBusy || !images.some(image => image.isPublic && selectedIds.has(image.id))}>{t("imageBedPage.batch.setPrivate")}</ActionButton>
					<ActionButton type="button" variant="success" onClick={() => setPendingPublic({ images: selectedPrivate, copy: false })} disabled={batchBusy || !selectedPrivate.length}><Share2 size={16} aria-hidden />{t("imageBedPage.batch.setPublic")}</ActionButton>
				</div>
			)}

			{/* Stats Panel */}
			{showStats && stats && (
				<ImageBedStatsPanel stats={stats} onClose={() => setShowStats(false)} t={t} />
			)}

			{/* Upload Area */}
			{showLegacyUpload && canUpload && (
			<section id="image-bed-upload" className="border-b border-[var(--border)] pb-4">
				<div className="mt-2 grid grid-cols-1 items-center gap-2 text-xs sm:grid-cols-3">
					<FormField htmlFor="imageBedLegacyNode" label={t("imageBedPage.legacy.nodeLabel")}>
						<select id="imageBedLegacyNode" value={uploadForm.storageNodeId} onChange={(e) => setUploadForm(form => ({ ...form, storageNodeId: e.target.value }))} onClick={(e) => e.stopPropagation()} className={UI_INPUT}>
							<option value="">{t("imageBedPage.legacy.defaultNode")}</option>
							{uploadNodes.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
						</select>
						{moreUploadNodes && <ActionButton type="button" size="sm" variant="secondary" onClick={moreUploadNodes}>{t("imageBedPage.moreNodes")}</ActionButton>}
					</FormField>
					{/* The directory names where the linked copy goes; without a node there is no copy to place. */}
					{uploadForm.storageNodeId ? (
						<FormField htmlFor="imageBedLegacyPath" label={t("imageBedPage.legacy.pathLabel")}>
							<input id="imageBedLegacyPath" type="text" value={uploadForm.relativePath} onChange={(e) => setUploadForm(form => ({ ...form, relativePath: e.target.value }))} onClick={(e) => e.stopPropagation()} placeholder={t("imageBedPage.legacy.pathPlaceholder")} className={UI_INPUT} />
						</FormField>
					) : null}
					<FormField htmlFor="imageBedUploadAlbum" label={t("imageBedPage.legacy.albumLabel")}>
						{/* The upload album used to be taken from the search box, which is a
						    substring query — searching "cover" then dropping files created an
						    album named "cover". It is its own field now. */}
						<input id="imageBedUploadAlbum" type="text" value={uploadForm.album} onChange={(e) => setUploadForm(form => ({ ...form, album: e.target.value }))} onClick={(e) => e.stopPropagation()} placeholder={t("imageBedPage.legacy.albumPlaceholder")} className={UI_INPUT} />
					</FormField>
				</div>
				{!uploadForm.storageNodeId ? <p className="mt-2 text-xs text-[var(--text-secondary)]">{t("imageBedPage.legacy.defaultDestination")}</p> : null}
				<button
					type="button"
					data-dropzone=""
					data-drag-over={dragOver ? "" : undefined}
					disabled={uploading}
					onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
					onDragLeave={() => setDragOver(false)}
					onDrop={(e) => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files.length) handleUpload(e.dataTransfer.files); }}
					onClick={() => fileInputRef.current?.click()}
					className="mt-4"
				>
					<ImageIcon aria-hidden />
					<span className="block text-sm font-medium">{uploading ? t("imageBedPage.legacy.uploading") : t("imageBedPage.legacy.dropHint")}</span>
					<span className="block text-xs text-[var(--text-muted)]">{t("imageBedPage.legacy.fileTypes")}</span>
				</button>
				<input ref={fileInputRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { if (e.target.files) void handleUpload(e.target.files); e.target.value = ""; }} />
			</section>
			)}

			{/* Upload Progress */}
			<UploadProgressPanel uploadProgress={uploadProgress} uploading={uploading} t={t} />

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
						if (e.key === "Enter") void refreshImages(1);
					}}
					className={cn(UI_INPUT, "w-full sm:w-80")}
				/>
				<ActionButton type="button" variant="secondary" icon={<Search aria-hidden />} onClick={() => void refreshImages(1)}>{t("imageBedPage.search.submit")}</ActionButton>
				{search.trim() ? (
					<ActionButton type="button" variant="ghost" icon={<RefreshCw aria-hidden />} onClick={() => { setSearch(""); void refreshImages(1, ""); }}>{t("imageBedPage.search.reset")}</ActionButton>
				) : null}
			</div>

			{/* A failed load stays on the page with its reason and a way to try again; one passing toast said neither,
			    and a second failure in a row said nothing. */}
			{listError != null ? (
				<Notice tone="danger" className="mt-4" action={{ label: t("common.retry"), onClick: () => void refreshImages(page), disabled: loading }}>
					{describeFailure(t("imageBed.toast.fetchListFailed"), listError)}
				</Notice>
			) : null}

			{/* Image Grid */}
			{loading ? (
				<InlineLoading label={t("imageBedPage.loading")} />
			) : images.length === 0 ? (
				// "No images yet" under a failed load would be a statement about images nobody could read.
				listError != null ? null : (
					<EmptyState icon={<ImageIcon size={24} aria-hidden />} action={search.trim() ? <ActionButton onClick={() => { setSearch(""); void refreshImages(1, ""); }}>{t("imageBedPage.clearSearch")}</ActionButton> : canWrite && canReadStorage ? <ActionButton onClick={openPublishModal}>{t("imageBedPage.hero.publishFromStorage")}</ActionButton> : undefined}>
						{t(search.trim() ? "imageBedPage.filteredEmpty" : canWrite ? "imageBedPage.empty" : "imageBedPage.readEmpty")}
					</EmptyState>
				)
			) : (
				<ImageGrid
					images={images}
					batchMode={batchMode}
					selectedIds={selectedIds}
					canDelete={canDelete}
					formatDate={formatDate}
					formatPublishSource={formatSource}
					toggleSelect={toggleSelect}
					setPreviewImage={setPreviewImage}
					copyLink={copyLink}
					publishAndCopy={publishAndCopy}
					copyMarkdown={copyMarkdown}
					copyHTML={copyHTML}
					requestDelete={requestDelete}
					t={t}
				/>
			)}

			{/* Pagination */}
			<Pagination page={page} pageSize={30} totalItems={total} loading={loading} onPageChange={(nextPage) => void refreshImages(nextPage)} />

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
					formatSize={formatSize}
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
					publishForm={publishForm}
					storageNodes={publishNodes}
					loadMoreNodes={morePublishNodes}
					handlePublishFromStorage={handlePublishFromStorage}
					setPublishForm={setPublishForm}
					onClose={() => {
						if (publishing) return;
						setShowPublishModal(false);
					}}
					publishing={publishing}
					t={t}
				/>
			)}

			{pendingDelete && (
				<DeleteImageDialog
					pendingDelete={pendingDelete}
					deleting={deleting}
					confirmDelete={confirmDelete}
					onClose={() => {
						if (!deleting) setPendingDelete(null);
					}}
					t={t}
				/>
			)}

			</PageShell>
	);
}
