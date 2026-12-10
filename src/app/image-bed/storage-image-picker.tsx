"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { ChevronRight, Folder, ImageIcon } from "@/components/icons";
import { EmptyState } from "@/components/page-shell";
import { Notice, Spinner } from "@/components/ui-primitives";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { IMAGE_EXTENSIONS } from "@/lib/storage/mime-constants";
import { cn } from "@/lib/ui/cn";

import type { ImageBedT } from "./image-bed-sections";

type Listing = {
	folders: Array<{ name: string; displayName?: string; relativePath?: string | null; path: string }>;
	files: Array<{ id: string; name: string; relativePath: string; entryType: string; sizeLabel?: string | null }>;
	pagination?: { page: number; totalPages: number };
};

/** The image types publish-from-storage takes: the image extensions, without SVG (it can carry script). */
export function isPublishableImageName(name: string) {
	const dot = name.lastIndexOf(".");
	if (dot < 0) return false;
	const extension = name.slice(dot).toLowerCase();
	return IMAGE_EXTENSIONS.has(extension) && extension !== ".svg" && extension !== ".svgz";
}

/** "a/b/c" → ["a", "a/b", "a/b/c"]: the crumbs of a folder path. */
export function folderCrumbs(path: string) {
	const parts = path.split("/").filter(Boolean);
	return parts.map((name, index) => ({ name, path: parts.slice(0, index + 1).join("/") }));
}

/**
 * Pick the image to publish from the node's folders (S3-9): the dialog used to ask for its path typed by
 * hand. The listing is the file manager's own (/api/files/list), so it shows only what the account may
 * read on the node, of its customer; the typed path stays for whoever has one at hand.
 */
export function StorageImagePicker({
	nodeId,
	selectedPath,
	onPick,
	t,
}: {
	nodeId: string;
	selectedPath: string;
	onPick: (relativePath: string, name: string) => void;
	t: ImageBedT;
}) {
	const [folder, setFolder] = useState("");
	const [page, setPage] = useState(1);
	const [listing, setListing] = useState<Listing | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const request = useRef<AbortController | null>(null);

	// Another node starts at its root.
	const [shownNode, setShownNode] = useState(nodeId);
	if (shownNode !== nodeId) {
		setShownNode(nodeId);
		setFolder("");
		setPage(1);
		setListing(null);
	}

	const load = useCallback(async (signal: AbortSignal) => {
		const params = new URLSearchParams({ nodeId, page: String(page), pageSize: "100", sort: "name" });
		if (folder) params.set("path", folder);
		setLoading(true);
		setError(null);
		try {
			const data = await csrfFetch<Listing>(`/api/files/list?${params}`, { signal });
			if (!signal.aborted) setListing(data);
		} catch (cause) {
			if (!signal.aborted) setError(getErrorMessage(cause, t("imageBedPage.picker.loadFailed")));
		} finally {
			if (!signal.aborted) setLoading(false);
		}
	}, [folder, nodeId, page, t]);

	useEffect(() => {
		if (!nodeId) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		// Started from a task, not the effect body: the request's own state changes follow from it.
		const timer = window.setTimeout(() => void load(controller.signal), 0);
		return () => {
			window.clearTimeout(timer);
			controller.abort();
		};
	}, [load, nodeId, attempt]);

	if (!nodeId) {
		return <p className="text-xs text-[var(--text-muted)]">{t("imageBedPage.picker.chooseNode")}</p>;
	}

	const open = (path: string) => {
		setFolder(path);
		setPage(1);
	};
	const folders = listing?.folders ?? [];
	const images = (listing?.files ?? []).filter((file) => file.entryType !== "DIRECTORY" && isPublishableImageName(file.name));
	const totalPages = listing?.pagination?.totalPages ?? 1;

	return (
		<div data-inset className="space-y-2 p-2">
			<nav aria-label={t("imageBedPage.picker.location")} className="flex flex-wrap items-center gap-1 text-xs">
				<button type="button" className="rounded px-1.5 py-0.5 font-medium text-[var(--accent)] hover:underline" onClick={() => open("")}>
					{t("imageBedPage.picker.root")}
				</button>
				{folderCrumbs(folder).map((crumb) => (
					<span key={crumb.path} className="flex items-center gap-1">
						<ChevronRight size={12} aria-hidden className="text-[var(--text-muted)]" />
						<button type="button" className="rounded px-1.5 py-0.5 text-[var(--accent)] hover:underline" onClick={() => open(crumb.path)}>
							{crumb.name}
						</button>
					</span>
				))}
				{loading ? <Spinner size="sm" label={t("imageBedPage.picker.loading")} /> : null}
			</nav>
			{error ? (
				<Notice tone="danger" compact action={{ label: t("imageBedPage.picker.retry"), onClick: () => setAttempt((value) => value + 1) }}>
					{error}
				</Notice>
			) : null}
			<ul className="max-h-60 divide-y divide-[var(--border-subtle)] overflow-y-auto" aria-label={t("imageBedPage.picker.listLabel")}>
				{folders.map((entry) => {
					const path = entry.relativePath ?? entry.path;
					return (
						<li key={`folder:${path}`}>
							<button type="button" onClick={() => open(path)} className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]">
								<Folder size={15} aria-hidden className="shrink-0 text-[var(--text-muted)]" />
								<span className="min-w-0 truncate">{entry.displayName ?? entry.name}</span>
							</button>
						</li>
					);
				})}
				{images.map((file) => {
					const selected = file.relativePath === selectedPath;
					return (
						<li key={file.id}>
							<button
								type="button"
								aria-pressed={selected}
								onClick={() => onPick(file.relativePath, file.name)}
								className={cn("flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]", selected && "bg-[var(--accent-bg)] text-[var(--accent)]")}
							>
								<ImageIcon size={15} aria-hidden className="shrink-0" />
								<span className="min-w-0 flex-1 truncate">{file.name}</span>
								{file.sizeLabel ? <span className="shrink-0 text-xs text-[var(--text-muted)]">{file.sizeLabel}</span> : null}
							</button>
						</li>
					);
				})}
			</ul>
			{listing && !loading && folders.length === 0 && images.length === 0 ? (
				<EmptyState text={t("imageBedPage.picker.empty")} />
			) : null}
			{totalPages > 1 ? (
				<div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
					<ActionButton size="xs" variant="ghost" disabled={page <= 1 || loading} onClick={() => setPage((value) => value - 1)}>
						{t("imageBedPage.picker.previous")}
					</ActionButton>
					<span>{t("imageBedPage.picker.page", { page, total: totalPages })}</span>
					<ActionButton size="xs" variant="ghost" disabled={page >= totalPages || loading} onClick={() => setPage((value) => value + 1)}>
						{t("imageBedPage.picker.next")}
					</ActionButton>
				</div>
			) : null}
		</div>
	);
}
