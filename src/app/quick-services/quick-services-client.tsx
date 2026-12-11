"use client";

import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { X } from "@/components/icons";

import { useState, useMemo, useEffect, useRef } from "react";
import { buildQuickServiceAccessDescriptor } from "@/lib/quick-service/access-url";
import { EmptyState, Toolbar } from "@/components/page-shell";
import { Badge, CONTROL_CLASS, InlineLoading, Notice, SegmentedTabs } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { operationTaskHref } from "@/lib/ui/deep-links";
import {
	useQuickServiceActions,
	type ConfigPreview,
	type UseQuickServiceActionsInput,
} from "./use-quick-service-actions";
import { getQuickServiceJobStatesAction } from "./actions";
import {
	PendingUninstallDialogLazy,
	ConfigPreviewDialogLazy,
} from "./quick-services-dialogs-lazy";
import { ServiceCard } from "./quick-service-card";
import { InstallDialog } from "./install-dialog";
import { SourcesPanel, useSourceDraft } from "./quick-services-sources-panel";
import { CATEGORY_ORDER, buildCategoryLabels, buildQuickServiceViewModel, getEnvCount, getPrimaryContainerPort, getVolumeMounts, type AppSource, type CatalogItem, type Tab } from "./quick-services-shared";
import { useQuickServiceCatalog } from "./use-quick-service-catalog";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { IconBadgeCheck, IconBlocks, IconGlobe, IconShield } from "@/components/nav-icons";

/* ── Main Component ─────────────────────────────────────────────── */

/** The page's server action, in the shape the actions hook reads job states in. */
async function readJobStates(jobIds: string[]) {
	const result = await getQuickServiceJobStatesAction(jobIds);
	return "jobs" in result ? result.jobs : result;
}

/** A failed install a notification pointed at (`?failed=<slug>&task=job:<id>`). */
export type FailedInstallLink = { slug: string; taskId: string | null };

export function QuickServicesClient({
	requestedServer,
	canManage,
	canManageHubHost,
	canReadServers: propsCanReadServers = true,
	canReadTasks = true,
	failedInstall = null,
	jobStateReader = readJobStates,
}: {
	requestedServer?: string;
	canManage: boolean;
	/** Only a platform manager may target the hub host (its Docker socket runs the control plane). */
	canManageHubHost: boolean;
	canReadServers?: boolean;
	canReadTasks?: boolean;
	/** The failed install the failure notification leads to: its reason is shown at the top of the page. */
	failedInstall?: FailedInstallLink | null;
	/** Reads where queued jobs stand; the page's server action unless a test hands in its own. */
	jobStateReader?: UseQuickServiceActionsInput["fetchJobStates"];
}) {
	const { t } = useI18n();
	const sourceDraft = useSourceDraft();
	const categoryLabels = buildCategoryLabels(t);
	const {
		catalog,
		remoteCatalog,
		sources,
		usedPorts,
		dockerStatus,
		servers,
		selectedServerId,
		setSelectedServerId,
		loading,
		error,
		sourcesError,
		hostName,
		quickServicePublicHost,
		fetchCatalog,
		fetchSources,
	} = useQuickServiceCatalog(t, canManageHubHost, requestedServer);
	const canReadServers = propsCanReadServers;
	const dockerHref = selectedServerId
		? (canReadServers ? `/docker?server=${encodeURIComponent(selectedServerId)}` : undefined)
		: "/docker";
	const [installedOn, setInstalledOn] = useState<string | null>(null);
	const { state: filters, setField, patch } = useUrlQueryState({ tab: "store", q: "", category: "all" });
	const tab: Tab = filters.tab === "community" || filters.tab === "installed" || (canManageHubHost && filters.tab === "sources") ? filters.tab : "store";
	useEffect(() => { if (filters.tab !== tab) setField("tab", tab); }, [filters.tab, tab, setField]);
	// Install dialog state (the dialog body ships in <InstallDialog />)
	const [installDialog, setInstallDialog] = useState<CatalogItem | null>(null);
	const [configPreview, setConfigPreview] = useState<ConfigPreview<CatalogItem> | null>(null);
	const [pendingUninstall, setPendingUninstall] = useState<{ slug: string; name: string; deleteVolumes: boolean } | null>(null);
	const [pendingSourceDelete, setPendingSourceDelete] = useState<{ id: string; displayName: string } | null>(null);
	// Sync state is owned by useQuickServiceActions (see use-quick-service-actions.ts)
	// Search
	const search = filters.q;
	const setSearch = (value: string) => setField("q", value);
	const categoryFilter = filters.category;
	const setCategoryFilter = (value: string) => setField("category", value);
	const selectTab = (nextTab: Tab) => {
		patch({ tab: nextTab, category: "all" });
	};

	// Action handlers + message + actionSlug + syncing now live in the
	// useQuickServiceActions hook (extracted in R23).
	const actions = useQuickServiceActions({ fetchCatalog, fetchSources, selectedServerId, canReadTasks, fetchJobStates: jobStateReader });
	// The failed install a notification led here: its reason, read once from the job (the notice never carries it).
	const [failure, setFailure] = useState<{ slug: string; reason: string | null; taskId: string | null } | null>(null);
	const failedTaskId = failedInstall?.taskId ?? null;
	const failedSlug = failedInstall?.slug ?? null;
	useEffect(() => {
		if (!failedSlug) return;
		let cancelled = false;
		const jobId = failedTaskId?.startsWith("job:") ? failedTaskId.slice(4) : null;
		void (async () => {
			let reason: string | null = null;
			if (jobId) {
				try {
					const states = await jobStateReader([jobId]);
					const state = Array.isArray(states) ? states[0] : null;
					reason = !Array.isArray(states) ? t("qsActions.jobAccessChanged") : state && (state.status === "failed" || state.status === "cancelled") ? state.error : null;
				} catch {
					reason = null;
				}
			}
			if (!cancelled) setFailure({ slug: failedSlug, reason, taskId: failedTaskId });
		})();
		return () => { cancelled = true; };
	}, [failedSlug, failedTaskId, jobStateReader, t]);
	const targetEpoch = useRef(0);
	useEffect(() => {
		++targetEpoch.current;
		setInstalledOn(null);
		setInstallDialog(null);
		setConfigPreview(null);
		setPendingUninstall(null);
	}, [selectedServerId]);
	const selectedTargetLabel = selectedServerId
		? (servers.find((server) => server.id === selectedServerId)?.name ?? t("qsPage.targetNodeRemote"))
		: t("qsPage.targetHubHost");
	const selectedServerHost = selectedServerId
		? (servers.find((server) => server.id === selectedServerId)?.host ?? "")
		: "";
	const quickServiceAccessHost = selectedServerHost || quickServicePublicHost;
	const quickServiceAccessProtocol = selectedServerHost ? "http:" : undefined;

	const openInstallDialog = (item: CatalogItem) => {
		if (dockerStatus && !dockerStatus.available) {
			actions.showMessage({
				type:"err",
				text: dockerStatus.installHint
					? t("qsPage.dockerMessage", { message: dockerStatus.message ?? "", hint: dockerStatus.installHint })
					: (dockerStatus.message ?? t("qsPage.dockerUnavailable")),
			});
			return;
		}
		setInstallDialog(item);
	};

	const closeInstallDialog = () => {
		setInstallDialog(null);
	};

	const advanceInstall = (port: number) => {
		if (installDialog) setConfigPreview({ action:"install", item: installDialog, port, targetLabel: selectedTargetLabel });
	};

	const requestUpdate = (item: CatalogItem) => {
		setConfigPreview({ action:"update", item, port: item.port ?? item.defaultPort, targetLabel: selectedTargetLabel });
	};

	const confirmConfigPreview = () => {
		if (!configPreview) return;
		if (configPreview.action ==="install") {
			// Mirror the original doInstall side effects: clear the dialog
			// and the preview state, then run the network call through
			// the hook so actionSlug / message state stay coherent.
			const preview = configPreview;
			setConfigPreview(null);
			closeInstallDialog();
			const epoch = targetEpoch.current;
			void actions.doInstall(preview).then(async ok => {
				if (!ok || epoch !== targetEpoch.current) return;
				if (ok === "reviewChanged") {
					const refreshed = await fetchCatalog();
					if (epoch !== targetEpoch.current) return;
					const item = refreshed?.find(candidate => candidate.slug === preview.item.slug);
					if (item) setConfigPreview({ ...preview, item, reviewChanged: true });
					else if (refreshed) actions.showMessage({ type: "err", text: t("qsPage.installConfigMissing") });
					return;
				}
				setInstalledOn(selectedServerId);
				// The queued install is followed on the Installed tab, where its card waits for the worker.
				patch({ tab: "installed", category: "all", q: "" });
			});
			return;
		}
		const target = configPreview.item;
		setConfigPreview(null);
		actions.doAction(target.slug, "update", target.name);
	};

	const requestUninstall = (item: CatalogItem) => {
		setPendingUninstall({ slug: item.slug, name: item.name, deleteVolumes: false });
	};

	/** An installed app shown in the recommended rail: open it where it is managed. */
	const manageInstalled = (item: CatalogItem) => {
		patch({ tab: "installed", category: "all", q: item.name });
	};

	const doUninstall = async () => {
		if (!pendingUninstall) return;
		const target = pendingUninstall;
		setPendingUninstall(null);
		await actions.doUninstall(target);
	};

	const requestDeleteSource = (source: AppSource) => {
		setPendingSourceDelete({ id: source.id, displayName: source.displayName });
	};

	const doDeleteSource = async () => {
		if (!pendingSourceDelete) return;
		const id = pendingSourceDelete.id;
		setPendingSourceDelete(null);
		await actions.doDeleteSource(id);
	};
	// An install still waiting for the worker has no service row yet: it is shown as queued (on the Installed tab,
	// where the page goes after queueing it) instead of as an app nobody has asked for.
	const pendingJobs = actions.pendingJobs;
	const { installed, localAvailable, remoteAvailable, summary, grouped, recommendedItems, runningItems, errorItems } = useMemo(() => {
		const queuedSlugs = new Set(pendingJobs.filter((job) => job.action === "install").map((job) => job.slug));
		const withQueued = (items: CatalogItem[]) => queuedSlugs.size === 0
			? items
			: items.map((item) => (item.status === "available" && queuedSlugs.has(item.slug) ? { ...item, status: "queued" } : item));
		return buildQuickServiceViewModel(withQueued(catalog), withQueued(remoteCatalog), tab, search);
	}, [catalog, remoteCatalog, search, tab, pendingJobs]);
	const failedName = failure ? ([...catalog, ...remoteCatalog].find((item) => item.slug === failure.slug)?.name ?? failure.slug) : "";
	const categoryCounts = Object.fromEntries(CATEGORY_ORDER.map((category) => [category, grouped[category]?.length ?? 0]));

	const targetSelect = (
		<select
			value={selectedServerId}
			onChange={(e) => setSelectedServerId(e.target.value)}
			className={`${CONTROL_CLASS} sm:max-w-sm`}
			aria-label={t("qsPage.targetNode")}
		>
			{canManageHubHost && <option value="">{t("qsPage.targetHubHost")}</option>}
			{servers.map((server) => (
				<option key={server.id} value={server.id}>
					{server.name} ({server.host})
				</option>
			))}
		</select>
	);

	if (loading) return <InlineLoading label={t("qsPage.loading")} className="py-12" />;
	if (error) {
		// The node that failed (a Windows machine, one that is offline) stays selectable: with the whole page replaced by
		// the error, "retry" asked the same node again and only a reload (to the hub host) got out.
		return (
			<div className="grid gap-3">
				{targetSelect}
				{requestedServer && <ButtonLink href="/quick-services">{t("qsPage.chooseTarget")}</ButtonLink>}
				<Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void fetchCatalog({ retry: true }) }}>{error}</Notice>
			</div>
		);
	}

	if (!canManage) {
		return <EmptyState text={t("qsPage.permissionDenied")} variant="boxed" icon={<IconShield />} />;
	}

	const quickServiceAccess = (item: CatalogItem) => buildQuickServiceAccessDescriptor({
		port: item.port,
		defaultPort: item.defaultPort,
		browserHost: hostName,
		configuredHost: quickServiceAccessHost,
		protocol: quickServiceAccessProtocol ?? (typeof window !=="undefined" ? window.location.protocol : null),
		path: item.path,
	});
	const accessHostLabel = quickServiceAccessHost || hostName || t("qsPage.currentHost");
	const staleSources = sources.filter((source) => source.enabled && source.lastSyncStatus !=="success");
	const lastSyncedSource = sources
		.filter((source) => source.lastSyncAt)
		.sort((a, b) => new Date(b.lastSyncAt ?? 0).getTime() - new Date(a.lastSyncAt ?? 0).getTime())[0];
	const nextAction = errorItems.length > 0
		? { label: t("qsPage.viewErrorServices"), tab:"installed" as Tab, tone:"rose" }
		: runningItems.length > 0
			? { label: t("qsPage.manageRunningServices"), tab:"installed" as Tab, tone:"emerald" }
			: { label: t("qsPage.installRecommendedServices"), tab:"store" as Tab, tone:"cyan" };
	const renderServiceCard = (item: CatalogItem, cardTab: Tab, keyPrefix = "") => {
		const pendingJob = pendingJobs.find((job) => job.slug === item.slug);
		return (
			<ServiceCard
				key={`${keyPrefix}${item.slug}`}
				item={item}
				tab={cardTab === "community" ? "store" : cardTab}
				busy={actions.isBusy(item.slug)}
				pendingTaskHref={pendingJob && canReadTasks ? operationTaskHref(pendingJob.taskId) : undefined}
				onInstall={() => openInstallDialog(item)}
				onStart={() => actions.doAction(item.slug, "start", item.name)}
				onStop={() => actions.doAction(item.slug, "stop", item.name)}
				onUpdate={() => requestUpdate(item)}
				onSync={() => actions.doAction(item.slug, "sync", item.name)}
				onUninstall={() => requestUninstall(item)}
				onResetCredentials={() => void actions.doAction(item.slug, "reset_credentials", item.name)}
				onManage={() => manageInstalled(item)}
				dockerHref={dockerHref}
				accessHost={quickServiceAccessHost}
				accessProtocol={quickServiceAccessProtocol}
			/>
		);
	};

	return (
		<div className="space-y-6">
			{failure ? (
				<Notice
					tone="danger"
					title={t("qsPage.failedInstall.title", { name: failedName })}
					onDismiss={() => setFailure(null)}
					dismissLabel={t("common.close")}
					data-testid="quick-service-failed-install"
				>
					<p className="whitespace-pre-wrap break-words">{failure.reason ?? t("qsPage.failedInstall.noReason")}</p>
					{failure.taskId && canReadTasks ? (
						<ButtonLink href={operationTaskHref(failure.taskId)} size="sm" className="mt-2">{t("qsPage.viewTaskCenter")}</ButtonLink>
					) : null}
				</Notice>
			) : null}
			{installedOn === selectedServerId && dockerHref && <Notice tone="success" onDismiss={() => setInstalledOn(null)} dismissLabel={t("common.close")}><ButtonLink href={dockerHref}>{t("qsPage.inspectContainers")}</ButtonLink></Notice>}
			{sourcesError ? <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void fetchSources() }}>{sourcesError}</Notice> : null}
			{dockerStatus && !dockerStatus.available ? (
				<Notice tone="warning" title={t("qsPage.dockerNotReadyTitle")}>
					<p>{dockerStatus.message}</p>
					{dockerStatus.installHint ? <p data-code-surface="true" className="ui-mono mt-2 rounded-md bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)]">{dockerStatus.installHint}</p> : null}
				</Notice>
			) : null}


			<div data-card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<div>
					<p className="text-xs font-medium text-[var(--text-muted)]">{t("qsPage.targetNode")}</p>
					<p className="mt-1 text-sm text-[var(--text-primary)]">{selectedTargetLabel}</p>
					<p className="mt-1 text-xs text-[var(--text-secondary)]">
						{selectedServerId ? t("qsPage.targetNodeRemoteHint") : t("qsPage.targetNodeHubHint")}
					</p>
				</div>
				{targetSelect}
			</div>

			<SegmentedTabs
				ariaLabel={t("qsPage.title")}
				value={tab}
				onChange={(value) => selectTab(value as Tab)}
				items={[
					{ id: "store", label: t("qsPage.tabStore"), badge: localAvailable.length },
					{ id: "community", label: t("qsPage.tabCommunity"), badge: remoteAvailable.length },
					{ id: "installed", label: t("qsPage.tabInstalled"), badge: installed.length },
					...(canManageHubHost ? [{ id: "sources", label: t("qsPage.tabSources"), badge: sources.length }] : []),
				]}
			/>
			<div className="flex flex-wrap gap-3 text-xs text-[var(--text-muted)]">
				<span>{t("qsPage.summaryRunning")} · {summary.running}</span>
				<span>{t("qsPage.summaryStopped")} · {summary.stopped}</span>
				<span>{t("qsPage.summaryError")} · {summary.error}</span>
				<span>{t("qsPage.summaryAvailable")} · {summary.available}</span>
			</div>

			<section className="grid gap-3 lg:grid-cols-3">
				<div data-tile className="p-4">
					<div className="flex items-start justify-between gap-3">
						<div>
							<p className="text-xs text-[var(--text-muted)]">{t("qsPage.runningOverview")}</p>
							<h2 className="ui-title-section mt-1">{runningItems.length > 0 ? t("qsPage.runningOnlineCount", { count: runningItems.length }) : t("qsPage.noRunningServicesYet")}</h2>
							</div>
							<ActionButton
								size="sm"
								variant={nextAction.tone === "rose" ? "danger" : "secondary"}
								onClick={() => selectTab(nextAction.tab)}
							>
								{nextAction.label}
							</ActionButton>
					</div>
					<div className="mt-4 grid gap-2 sm:grid-cols-2">
						{runningItems.slice(0, 4).map((item) => {
							const access = quickServiceAccess(item);
							const cardBody = (
								<>
									<div className="flex items-center justify-between gap-2">
										<span className="truncate text-sm font-medium text-[var(--text-primary)]">{item.name}</span>
										<span className="ui-mono text-xs text-[var(--text-muted)]">:{item.port ?? item.defaultPort}</span>
									</div>
									<p className="mt-1 truncate text-xs text-[var(--text-muted)]">{access?.url ?? `${accessHostLabel}:${item.port ?? item.defaultPort}`}</p>
									{access ? <p className="mt-2 text-xs font-medium text-[var(--accent)]">{t(`qsPage.access.${access.mode}.label`)}</p> : <p className="mt-2 text-xs font-medium text-[var(--text-muted)]">{t("qsPage.accessEntryUnconfigured", { name: item.name })}</p>}
								</>
							);
							if (!access) {
								return (
									<div key={item.slug} aria-label={t("qsPage.accessEntryUnconfigured", { name: item.name })} data-inset className="p-3 opacity-80">
										{cardBody}
									</div>
								);
							}
							return (
								<a key={item.slug} href={access.url} target="_blank" rel="noreferrer" aria-label={t("qsPage.accessEntry", { name: item.name, label: t(`qsPage.access.${access.mode}.label`) })} data-inset className="p-3 transition hover:bg-[var(--surface-hover)]">
									{cardBody}
								</a>
							);
						})}
						{runningItems.length === 0 && <p className="text-sm text-[var(--text-muted)]">{t("qsPage.recommendedHint")}</p>}
					</div>
				</div>
				<div data-tile className="p-4">
					<p className="text-xs text-[var(--text-muted)]">{t("qsPage.portsLabel")}</p>
					<h3 className="ui-title-section mt-1">{t("qsPage.listeningPortsCount", { count: usedPorts.length })}</h3>
					<p className="mt-2 text-sm leading-6 text-[var(--text-muted)]">{t("qsPage.portsHint")}</p>
					<div className="mt-3 flex flex-wrap gap-1.5">
						{usedPorts.slice(0, 8).map((port) => <Badge key={port}>{port}</Badge>)}
					</div>
				</div>
				{canManageHubHost && <Disclosure variant="inset" title={staleSources.length > 0 ? `${t("qsPage.sourcesLabel")} · ${t("qsPage.handleStaleSources", { count: staleSources.length })}` : t("qsPage.sourcesLabel")} description={lastSyncedSource ? t("qsPage.lastSynced", { name: lastSyncedSource.displayName }) : t("qsPage.noSyncRecord")}>
					<p className="text-xs text-[var(--text-muted)]">{t("qsPage.sourcesEnabledCount", { enabled: sources.filter((s) => s.enabled).length, total: sources.length })}</p>
					<ActionButton size="sm" variant="secondary" onClick={() => selectTab("sources")} className="mt-3">
						{staleSources.length > 0 ? t("qsPage.handleStaleSources", { count: staleSources.length }) : t("qsPage.manageSources")}
					</ActionButton>
				</Disclosure>}
			</section>

			<Toolbar className="flex-col items-stretch gap-3 sm:flex-row sm:items-end">
				<div className="min-w-0 flex-1 space-y-1.5">
					<label htmlFor="quick-service-search" className="ui-label block">
						{t("qsPage.searchLabel")}
					</label>
					<div className="relative">
						<input
							id="quick-service-search"
							type="search"
							data-input
							value={search}
							onChange={(e) => setSearch(e.target.value)}
							placeholder={t("qsPage.searchPlaceholder")}
							className={`${CONTROL_CLASS} pr-9`}
						/>
						{search ? (
							<button type="button" aria-label={t("common.clear")} title={t("common.clear")} onClick={() => setSearch("")} className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]">
								<X size={16} aria-hidden />
							</button>
						) : null}
					</div>
				</div>
				{tab !== "sources" ? (
					<label className="ui-label space-y-1.5">
						<span className="block">{t("qsPage.categoryFilter")}</span>
						<select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)} className={`${CONTROL_CLASS} min-w-40`}>
							<option value="all">{t("qsPage.categoryAll")}</option>
							{CATEGORY_ORDER.filter((category) => (categoryCounts[category] ?? 0) > 0).map((category) => (
								<option key={category} value={category}>{categoryLabels[category]} ({categoryCounts[category]})</option>
							))}
						</select>
					</label>
				) : null}
			</Toolbar>

			{tab ==="store" && !search && recommendedItems.length > 0 && (
				<section className="space-y-3">
					<div className="flex items-center justify-between gap-3">
						<div>
							<h2 className="ui-title-section">{t("qsPage.recommendedHeader")}</h2>
							<p className="mt-1 text-xs text-[var(--text-muted)]">{t("qsPage.recommendedSubheader")}</p>
						</div>
					</div>
					<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
							{recommendedItems.map((item) => renderServiceCard(item, "store", "recommended-"))}
					</div>
				</section>
			)}



			{/* Sources management tab (extracted to <SourcesPanel /> in TR-036 T37) */}
			{canManageHubHost && tab === "sources" && (
				<SourcesPanel
					draft={sourceDraft} sources={sources}
					actions={{
						doSync: actions.doSync,
						doToggleSource: actions.doToggleSource,
						doAddSource: actions.doAddSource,
						syncing: actions.syncing,
					}}
					onRequestDeleteSource={requestDeleteSource}
				/>
			)}

			{/* Store / Community / Installed content */}
			{tab !=="sources" && CATEGORY_ORDER.filter((cat) => categoryFilter === "all" || categoryFilter === cat).map((cat) => {
				const items = grouped[cat]!;
				if (items.length === 0) return null;
				return (
					<div key={cat} className="space-y-3">
						<h2 className="ui-title-section">{categoryLabels[cat] ?? cat}</h2>
						<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
								{items.map((item) => renderServiceCard(item, tab))}
						</div>
					</div>
				);
			})}

			{tab ==="installed" && installed.length === 0 && (
				<EmptyState icon={<IconBlocks />} variant="boxed" action={<ActionButton onClick={() => { setSearch(""); selectTab("store"); }}>{t("qsPage.browseCatalog")}</ActionButton>}>
					{t("qsPage.emptyInstalled")}
				</EmptyState>
			)}
			{tab ==="store" && localAvailable.length === 0 && (
				<EmptyState icon={<IconBadgeCheck />} variant="boxed">
					{t("qsPage.emptyStore")}
				</EmptyState>
			)}
			{tab ==="community" && remoteAvailable.length === 0 && (
				<EmptyState icon={<IconGlobe size={20} />} variant="boxed">
					{sources.some((s) => s.enabled) ? t("qsPage.emptyCommunityAllInstalled") : t("qsPage.emptyCommunityHint")}
				</EmptyState>
			)}

			{/* Install Dialog (port picker) — extracted to <InstallDialog /> in TR-036 T37 */}
			<InstallDialog
				open={installDialog}
				targetLabel={selectedTargetLabel}
				serverId={selectedServerId || undefined}
				onClose={closeInstallDialog}
				onAdvance={advanceInstall}
				getEnvCount={getEnvCount}
				getVolumeMounts={getVolumeMounts}
				getPrimaryContainerPort={getPrimaryContainerPort}
			/>

			{/* Install / update config preview — lazy chunk via ConfigPreviewDialogLazy */}
			<ConfigPreviewDialogLazy
				configPreview={configPreview}
				getEnvCount={getEnvCount}
				getVolumeMounts={getVolumeMounts}
				getPrimaryContainerPort={getPrimaryContainerPort}
				onCancel={() => setConfigPreview(null)}
				onConfirm={confirmConfigPreview}
			/>

			<PendingUninstallDialogLazy
				pending={pendingUninstall}
				supportsDataDeletion={!selectedServerId}
				onCancel={() => setPendingUninstall(null)}
				onConfirm={doUninstall}
				onToggleDeleteVolumes={(next) =>
					setPendingUninstall((current) => (current ? { ...current, deleteVolumes: next } : current))
				}
			/>

			{/* Source-delete confirmation — shared ConfirmDialog (was a hand-rolled clone) */}
			<ConfirmDialog
				open={pendingSourceDelete !== null}
				title={t("qsPage.deleteSourceTitle")}
				description={pendingSourceDelete ? t("qsPage.deleteSourceBody", { name: pendingSourceDelete.displayName }) : undefined}
				cancelLabel={t("qsPage.cancel")}
				confirmLabel={t("qsPage.confirmDelete")}
				onCancel={() => setPendingSourceDelete(null)}
				onConfirm={doDeleteSource}
				ariaLabel={t("qsPage.deleteSourceAria")}
			/>
		</div>
	);
}
