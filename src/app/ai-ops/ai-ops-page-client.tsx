/**
 * /ai-ops 页面 client component.
 *
 * Renders the AI ops UI shell:
 *   - Summary cards (total / byStatus / byMode / last scan / last error)
 *   - Logs table with filters (mode / status / triggerType)
 *   - Detail panel (findings + recommended actions + executed actions)
 *   - Settings editor (mode select + providerId text input + scan button)
 *
 * Mirrors the cost-summary page pattern: the server pre-loads summary +
 * logs + settings, and the client re-fetches on filter / scan / execute /
 * settings change via the existing /api/ai/ops/* routes.
 */
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useApiResource } from "@/lib/hooks/use-api-resource";
import { Notice } from "@/components/ui-primitives";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { api } from "@/lib/http/api-client";
import { describeFailure } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";

import type {
	AiOpsLogRecord,
	AiOpsExecutedAction,
	AiOpsMode,
	AiOpsStatus,
	AiOpsTriggerType,
} from "@/lib/ai/ops/types";
import type { AiOpsSummary } from "@/lib/ai/ops/service";
import { ActionButton } from "@/components/action-button";
import { PageGuide } from "@/components/page-guide";
import { PageHeader } from "@/components/page-shell";
import { aiProvidersHref } from "@/lib/ui/deep-links";
import {
	AiOpsDetailSection,
	AiOpsHeaderActions,
	AiOpsLogsSection,
	AiOpsSettingsSection,
	AiOpsSummarySection,
	type AiOpsSettings,
	type AiOpsStoredProvider,
} from "./ai-ops-sections";

/** How often, and for how long, the list is read again after a scan was queued. */
const SCAN_RESULT_POLL_MS = 5_000;
const SCAN_RESULT_WATCH_MS = 3 * 60_000;

type Props = {
	/** Page header; rendered here so the page's commands sit in its actions. */
	header?: { eyebrow?: string; title: string; description?: string };
	initialSummary: AiOpsSummary;
	initialLogs: AiOpsLogRecord[];
	initialTotal: number;
	initialHasMore: boolean;
	initialSettings: AiOpsSettings;
	providerOptions?: Array<{ id: string; name: string; defaultModel: string }>;
	/** What the saved provider setting points at; it may belong to another administrator, or be gone. */
	storedProvider?: AiOpsStoredProvider | null;
	canManage: boolean;
	canAutonomous: boolean;
	canChatAi?: boolean;
	canManageAi?: boolean;
	canManageAlerts?: boolean;
	canReadPlaybooks?: boolean;
};

export function AiOpsPageClient({
	header,
	initialSummary,
	initialLogs,
	initialTotal,
	initialHasMore,
	initialSettings,
	providerOptions = [],
	storedProvider = null,
	canManage,
	canAutonomous,
	canChatAi = false,
	canManageAi = false,
	canManageAlerts = false,
	canReadPlaybooks = false,
}: Props) {
	const { t } = useI18n();
	const { addToast } = useToast();

	const [logs, setLogs] = useState<AiOpsLogRecord[]>(initialLogs);
	const [logsPage, setLogsPage] = useState(0);
	const [totalLogs, setTotalLogs] = useState(initialTotal);
	const [hasMoreLogs, setHasMoreLogs] = useState(initialHasMore);
	const [loadingLogs, setLoadingLogs] = useState(false);
	const [summary, setSummary] = useState<AiOpsSummary>(initialSummary);
	const [settings, setSettings] = useState<AiOpsSettings>(initialSettings);
	const [modeFilter, setModeFilter] = useState<"all" | AiOpsMode>("all");
	const [statusFilter, setStatusFilter] = useState<"all" | AiOpsStatus>("all");
	const [triggerFilter, setTriggerFilter] = useState<"all" | AiOpsTriggerType>(
		"all",
	);
	const [scanning, setScanning] = useState(false);
	const [savingSettings, setSavingSettings] = useState(false);
	const [editingProvider, setEditingProvider] = useState(
		initialSettings.providerId ?? "",
	);
	const [analysisPaused, setAnalysisPaused] = useState(storedProvider?.approved === false);
	const [selectedLogId, setSelectedLogId] = useState<string | null>(
		initialLogs[0]?.id ?? null,
	);
	const [finishedId, setFinishedId] = useState<string | null>(null);
	const [focusedId, setFocusedId] = useState<string | null>(null);
	const selectionVersion = useRef(0);
	const selectLog = (id: string) => {
		selectionVersion.current += 1;
		setFocusedId(null);
		setSelectedLogId(id);
		if (finishedId === id) setFinishedId(null);
		requestAnimationFrame(() => document.getElementById("ai-ops-detail")?.scrollIntoView?.({ block: "start" }));
	};
	const [executing, setExecuting] = useState<string | null>(null);
	// Only the latest load may write the list: an earlier filter's answer
	// arriving late replaced the list under the newer filter.
	const latestLoad = useRef(0);
	const browse = () => {
		selectionVersion.current += 1;
		setFocusedId(null);
	};
	const loadLogsPage = useCallback(async (targetPage: number, jobId?: string) => {
		const load = ++latestLoad.current;
		setLoadingLogs(true);
		try {
			const params = new URLSearchParams();
			if (modeFilter !== "all") params.set("mode", modeFilter);
			if (statusFilter !== "all") params.set("status", statusFilter);
			if (triggerFilter !== "all") params.set("triggerType", triggerFilter);
			params.set("limit", "20");
			params.set("offset", String(targetPage * 20));
			const [logsBody, summaryBody] = await Promise.all([
				api.get<{ logs: AiOpsLogRecord[]; total: number; hasMore: boolean }>(`/api/ai/ops/logs?${params.toString()}`),
				api.get<{ summary: AiOpsSummary; jobStatus?: string | null; logId?: string | null }>(
					jobId ? `/api/ai/ops/summary?jobId=${encodeURIComponent(jobId)}` : "/api/ai/ops/summary",
				),
			]);
			if (load !== latestLoad.current) return null;
			setLogs(logsBody.logs);
			setLogsPage(targetPage);
			setTotalLogs(logsBody.total);
			setHasMoreLogs(logsBody.hasMore);
			setSummary(summaryBody.summary);
			setSelectedLogId((prev) =>
				prev && logsBody.logs.some((l) => l.id === prev)
					? prev
					: (logsBody.logs[0]?.id ?? null),
			);
			return summaryBody;
		} catch (error) {
			if (load !== latestLoad.current) return null;
			addToast("error", describeFailure(t("aiOpsPage.actions.loadFailed"), error));
			return null;
		} finally {
			if (load === latestLoad.current) setLoadingLogs(false);
		}
	}, [modeFilter, statusFilter, triggerFilter, addToast, t]);

	const reload = useCallback(
		async (jobId?: string) => loadLogsPage(logsPage, jobId),
		[loadLogsPage, logsPage],
	);

	// Refetch when filters change. Skip the initial mount so the
	// server-provided initial data stays as-is (avoids a redundant round
	// trip on first paint and the React 19 set-state-in-effect warning).
	const isFirstRender = useRef(true);
	useEffect(() => {
		if (isFirstRender.current) {
			isFirstRender.current = false;
			return;
		}
		void loadLogsPage(0);
	}, [loadLogsPage]);

	// Filtered logs may show older or unrelated scans. Follow the actual queued job.
	const scanWatch = useRef<number | null>(null);
	const scanWatchGen = useRef(0);
	const mountedRef = useRef(true);
	// The list as it is filtered and paged now, not as it was when the scan was requested.
	const reloadNow = useRef(reload);
	useEffect(() => {
		reloadNow.current = reload;
	}, [reload]);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			scanWatchGen.current += 1;
			if (scanWatch.current !== null) window.clearTimeout(scanWatch.current);
		};
	}, []);
	const watchForScanResult = useCallback((jobId: string, selection: number) => {
		const startedAt = Date.now();
		const gen = ++scanWatchGen.current;
		if (scanWatch.current !== null) window.clearTimeout(scanWatch.current);
		const look = async () => {
			scanWatch.current = null;
			const result = await reloadNow.current(jobId);
			const status = result?.jobStatus;
			if (!mountedRef.current || gen !== scanWatchGen.current) return;
			if (status === "FAILED" || status === "CANCELLED") {
				addToast("error", t("aiOpsPage.actions.scanFailed"));
				return;
			}
			if (status === "COMPLETED") {
				if (result?.logId) {
					if (selection === selectionVersion.current) setFocusedId(result.logId);
					else setFinishedId(result.logId);
				}
				addToast("success", t("aiOpsPage.actions.scanFinished"));
				return;
			}
			if (Date.now() - startedAt < SCAN_RESULT_WATCH_MS) {
				scanWatch.current = window.setTimeout(() => { void look(); }, SCAN_RESULT_POLL_MS);
			} else {
				addToast("info", t("aiOpsPage.actions.scanTimedOut"));
			}
		};
		scanWatch.current = window.setTimeout(() => { void look(); }, SCAN_RESULT_POLL_MS);
	}, [addToast, t]);

	const triggerScan = useCallback(async () => {
		if (!canManage) return;
		const selection = selectionVersion.current;
		setScanning(true);
		try {
			const body = await api.post<{ triggered: boolean; jobId: string | null }>("/api/ai/ops/scan", {});
			// The scan is queued for the worker; the log row appears once it has run.
			addToast(
				"success",
				body.triggered
					? t("aiOpsPage.actions.scanQueued")
					: t("aiOpsPage.actions.scanning"),
			);
			await reloadNow.current();
			if (body.triggered && body.jobId && mountedRef.current) {
				setFinishedId(null);
				watchForScanResult(body.jobId, selection);
			}
		} catch (error) {
			addToast("error", describeFailure(t("aiOpsPage.actions.triggerFailed"), error));
		} finally {
			setScanning(false);
		}
	}, [canManage, addToast, t, watchForScanResult]);

	const saveSettings = useCallback(async (reauthorize = false) => {
		if (!canManage) return;
		setSavingSettings(true);
		// The provider goes along only when it was changed here: the saved one may be a colleague's.
		const approves = reauthorize || editingProvider !== (settings.providerId ?? "");
		try {
			const body = await api.patch<AiOpsSettings>("/api/ai/ops/settings", {
				mode: settings.mode,
				...(approves && { providerId: editingProvider }),
				...(reauthorize && { reauthorizeProvider: true }),
			});
			if (approves) setAnalysisPaused(false);
			setSettings(body);
			setEditingProvider(body.providerId ?? "");
			addToast("success", t("aiOpsPage.settings.saved"));
		} catch (error) {
			addToast("error", describeFailure(t("aiOpsPage.settings.saveFailed"), error));
		} finally {
			setSavingSettings(false);
		}
	}, [canManage, settings, editingProvider, addToast, t]);

	const ownsProvider = providerOptions.some((provider) => provider.id === storedProvider?.id);
	const row = useMemo(() => logs.find((log) => log.id === (focusedId ?? selectedLogId)), [logs, focusedId, selectedLogId]);
	// A filter, pagination or the list read racing job completion can hide the exact result.
	const remoteId = focusedId && (!row || row.status === "running") ? focusedId : null;
	const { data: extra, reload: reloadExtra, error: extraError, setData: setExtra } = useApiResource({
		key: remoteId,
		fetcher: (signal) => api.get<{ log: AiOpsLogRecord }>(`/api/ai/ops/logs/${encodeURIComponent(remoteId!)}`, { signal }),
	});
	const selectedLog = extra?.log ?? row;
	const reloadSelection = useCallback(async () => {
		await Promise.all([reloadNow.current(), remoteId && reloadExtra()]);
	}, [remoteId, reloadExtra]);

	const executeAction = useCallback(
		async (logId: string, actionId: string, forceAutonomous: boolean) => {
			if (!canManage) return;
			if (forceAutonomous && !canAutonomous) {
				addToast("error", t("aiOpsPage.actions.forceAutonomous"));
				return;
			}
			setExecuting(actionId);
			try {
				const body = await api.post<{ result: { ok: boolean; executed: boolean; action?: AiOpsExecutedAction; errorMessage?: string } }>(
					`/api/ai/ops/logs/${encodeURIComponent(logId)}/execute`,
					{ actionId, forceAutonomous },
				);
				const receipt = body.result.action;
				if (receipt?.executed) {
					const applyReceipt = (log: AiOpsLogRecord): AiOpsLogRecord => log.id === logId ? {
						...log,
						actions: log.actions.map((action) => action.id === actionId
							? { ...action, ...receipt, jobStatus: receipt.jobId ? "PENDING" : undefined }
							: action) as AiOpsLogRecord["actions"],
					} : log;
					setLogs((current) => current.map(applyReceipt));
					setExtra((current) => current && { log: applyReceipt(current.log) });
				}
				addToast(
					body.result.executed ? "success" : "info",
					body.result.executed
						? t(receipt?.jobId ? "aiOpsPage.receipt.queued" : "aiOpsPage.receipt.completed")
						: (body.result.errorMessage ??
							t("aiOpsPage.execute.requiresApproval")),
				);
				await reloadSelection();
			} catch (error) {
				addToast("error", describeFailure(t("aiOpsPage.actions.executeFailed"), error));
			} finally {
				setExecuting(null);
			}
		},
		[canManage, canAutonomous, addToast, t, reloadSelection, setExtra],
	);

	const approveAction = useCallback(
		async (logId: string, actionId: string) => {
			if (!canManage) return;
			setExecuting(actionId);
			try {
				const body = await api.post<{ result: { ok: boolean; errorMessage?: string } }>(
					`/api/ai/ops/logs/${encodeURIComponent(logId)}/approve`,
					{ actionId },
				);
				addToast(
					body.result.ok ? "success" : "error",
					body.result.ok
						? t("aiOpsPage.actions.approvedReady")
						: (body.result.errorMessage ?? t("aiOpsPage.actions.approvalFailed")),
				);
				await reloadSelection();
			} catch (error) {
				addToast("error", describeFailure(t("aiOpsPage.actions.approvalFailed"), error));
			} finally {
				setExecuting(null);
			}
		},
		[canManage, addToast, t, reloadSelection],
	);

	useResourcePolling({
		enabled: selectedLog?.actions.some((action) => action.jobStatus === "PENDING" || action.jobStatus === "RUNNING") ?? false,
		fetcher: reloadSelection,
		intervalSeconds: 5,
	});

	return (
		<div className="space-y-6">
			{header ? (
				<PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description} className="">
					<AiOpsHeaderActions
						canManage={canManage}
						scanning={scanning}
						onTriggerScan={() => void triggerScan()}
						onReload={() => void reloadSelection()}
						t={t}
					/>
				</PageHeader>
			) : null}
			{finishedId && (
				<Notice tone="info" action={{ label: t("aiOpsPage.actions.viewResult"), onClick: () => {
					setFocusedId(finishedId);
					setFinishedId(null);
					requestAnimationFrame(() => document.getElementById("ai-ops-detail")?.scrollIntoView?.({ block: "start" }));
				} }}>{t("aiOpsPage.actions.scanFinished")}</Notice>
			)}
			{analysisPaused && storedProvider ? (
				<Notice
					tone="warning"
					data-ai-ops-paused=""
					title={t("aiOpsPage.paused.title")}
					action={canManage && ownsProvider && editingProvider === storedProvider.id
						? { label: t("aiOpsPage.settings.reauthorize"), onClick: () => void saveSettings(true), disabled: savingSettings }
						: undefined}
				>
					{t(`aiOpsPage.paused.${!storedProvider.available ? "gone" : ownsProvider ? "own" : "other"}`, { name: storedProvider.name ?? storedProvider.id })}
				</Notice>
			) : null}
			<PageGuide
				title={t("aiOpsPage.guide.title")}
				summary={t("aiOpsPage.guide.summary")}
				steps={[
					t("aiOpsPage.guide.step1"),
					t("aiOpsPage.guide.step2"),
					t("aiOpsPage.guide.step3"),
				]}
				links={[
					...(canChatAi ? [{ href: canManageAi ? aiProvidersHref() : "/ai", label: t("aiOpsPage.guide.linkAi") }] : []),
					...(canManageAlerts ? [{ href: "/alert-rules", label: t("aiOpsPage.guide.linkAlerts") }] : []),
					...(canReadPlaybooks ? [{ href: "/playbooks", label: t("aiOpsPage.guide.linkPlaybooks") }] : []),
				]}
			/>
			<AiOpsSummarySection summary={summary} t={t} />
			{/* What the scans found first; the settings that change how they run come last. */}
			<AiOpsLogsSection
				logs={logs}
				page={logsPage}
				total={totalLogs}
				hasMore={hasMoreLogs}
				loading={loadingLogs}
				filters={{ modeFilter, statusFilter, triggerFilter,
					setModeFilter: (value) => { browse(); setModeFilter(value); },
					setStatusFilter: (value) => { browse(); setStatusFilter(value); },
					setTriggerFilter: (value) => { browse(); setTriggerFilter(value); },
				}}
				emptyAction={canManage ? (
					<ActionButton size="sm" variant="primary" disabled={scanning} onClick={() => void triggerScan()}>
						{scanning ? t("aiOpsPage.actions.scanning") : t("aiOpsPage.actions.triggerScan")}
					</ActionButton>
				) : undefined}
				selectedLogId={focusedId ?? selectedLogId}
				setSelectedLogId={selectLog}
				onPrevious={() => { browse(); void loadLogsPage(logsPage - 1); }}
				onNext={() => { browse(); void loadLogsPage(logsPage + 1); }}
				t={t}
			/>
			{extraError && <Notice tone="danger">{extraError}</Notice>}
			{selectedLog && (
				<AiOpsDetailSection
					selectedLog={selectedLog}
					canManage={canManage}
					canAutonomous={canAutonomous}
					executing={executing}
					onApproveAction={(logId, actionId) => void approveAction(logId, actionId)}
					onExecuteAction={(logId, actionId, forceAutonomous) => void executeAction(logId, actionId, forceAutonomous)}
					t={t}
				/>
			)}
			<AiOpsSettingsSection
				settings={settings}
				providerOptions={providerOptions}
				storedProvider={storedProvider}
				editingProvider={editingProvider}
				canManage={canManage}
				canManageAi={canManageAi}
				savingSettings={savingSettings}
				setSettings={setSettings}
				setEditingProvider={setEditingProvider}
				onSaveSettings={(reauthorize) => void saveSettings(reauthorize)}
				t={t}
			/>
		</div>
	);
}
