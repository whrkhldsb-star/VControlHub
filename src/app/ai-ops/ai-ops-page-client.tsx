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
  canChatAi?: boolean;
  canManageAi?: boolean;
  canManageAlerts?: boolean;
  canReadPlaybooks?: boolean;
};

function useOpsLogBrowser({ initialLogs, initialTotal, initialHasMore, initialSummary, canManage }: Props) {
  const { t } = useI18n();
  const { addToast } = useToast();

  const [logs, setLogs] = useState<AiOpsLogRecord[]>(initialLogs);
  const [logsPage, setLogsPage] = useState(0);
  const [totalLogs, setTotalLogs] = useState(initialTotal);
  const [hasMoreLogs, setHasMoreLogs] = useState(initialHasMore);
  const [targetPage, setTargetPage] = useState(0);
  const [summary, setSummary] = useState<AiOpsSummary>(initialSummary);
  const [modeFilter, setModeFilter] = useState<"all" | AiOpsMode>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | AiOpsStatus>("all");
  const [triggerFilter, setTriggerFilter] = useState<"all" | AiOpsTriggerType>(
    "all",
  );
  const [scanning, setScanning] = useState(false);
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

  const params = new URLSearchParams();
  if (modeFilter !== "all") params.set("mode", modeFilter);
  if (statusFilter !== "all") params.set("status", statusFilter);
  if (triggerFilter !== "all") params.set("triggerType", triggerFilter);
  params.set("limit", "20");
  params.set("offset", String(targetPage * 20));

  // A scan asks for its own job status alongside the current page of logs.
  const requestedJob = useRef<string | undefined>(undefined);
  const { loading: loadingLogs, reloadWithResult, reload: retryPage } = useApiResource({
    key: params.toString(),
    initialData: {
      logsBody: { logs: initialLogs, total: initialTotal, hasMore: initialHasMore },
      summaryBody: { summary: initialSummary },
      jobId: undefined,
    },
    fetcher: async (signal) => {
      const jobId = requestedJob.current;
      requestedJob.current = undefined;
      const [logsBody, summaryBody] = await Promise.all([
        api.get<{ logs: AiOpsLogRecord[]; total: number; hasMore: boolean }>(`/api/ai/ops/logs?${params}`, { signal }),
        api.get<{ summary: AiOpsSummary; jobStatus?: string | null; logId?: string | null }>(
          jobId ? `/api/ai/ops/summary?jobId=${encodeURIComponent(jobId)}` : "/api/ai/ops/summary",
          { signal },
        ),
      ]);
      return { logsBody, summaryBody, jobId };
    },
    onSuccess: ({ logsBody, summaryBody }) => {
      setLogs(logsBody.logs);
      setLogsPage(targetPage);
      setTotalLogs(logsBody.total);
      setHasMoreLogs(logsBody.hasMore);
      setSummary(summaryBody.summary);
      setSelectedLogId((prev) =>
        prev && logsBody.logs.some((log) => log.id === prev) ? prev : (logsBody.logs[0]?.id ?? null),
      );
    },
    onError: (error) => addToast("error", describeFailure(t("aiOpsPage.actions.loadFailed"), error)),
  });
  const browse = (page?: number) => {
    selectionVersion.current += 1;
    setFocusedId(null);
    if (page === targetPage) void retryPage();
    setTargetPage(page ?? 0);
  };
  const reload = useCallback(async (jobId?: string) => {
    requestedJob.current = jobId;
    const result = await reloadWithResult().catch(() => undefined);
    return result?.jobId === jobId ? result?.summaryBody : undefined;
  }, [reloadWithResult]);

  // Filtered logs may show older or unrelated scans. Follow the actual queued job.
  const scanWatch = useRef<number | null>(null);
  const scanWatchGen = useRef(0);
  const mountedRef = useRef(true);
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
      const result = await reload(jobId);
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
  }, [addToast, t, reload]);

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
      await reload();
      if (body.triggered && body.jobId && mountedRef.current) {
        setFinishedId(null);
        watchForScanResult(body.jobId, selection);
      }
    } catch (error) {
      addToast("error", describeFailure(t("aiOpsPage.actions.triggerFailed"), error));
    } finally {
      setScanning(false);
    }
  }, [canManage, addToast, t, watchForScanResult, reload]);

  return {
    logs, setLogs, summary, totalLogs, hasMoreLogs, logsPage, targetPage, loadingLogs, reload, browse,
    modeFilter, setModeFilter, statusFilter, setStatusFilter, triggerFilter, setTriggerFilter,
    selectedLogId, selectLog, focusedId, setFocusedId, finishedId, setFinishedId, scanning, triggerScan,
  };
}

export function AiOpsPageClient(props: Props) {
  const {
    header, initialSettings, providerOptions = [], storedProvider = null, canManage, canChatAi = false,
    canManageAi = false, canManageAlerts = false, canReadPlaybooks = false,
  } = props;
  const { t } = useI18n();
  const { addToast } = useToast();
  const {
    logs, setLogs, summary, totalLogs, hasMoreLogs, logsPage, targetPage, loadingLogs, reload, browse,
    modeFilter, setModeFilter, statusFilter, setStatusFilter, triggerFilter, setTriggerFilter,
    selectedLogId, selectLog, focusedId, setFocusedId, finishedId, setFinishedId, scanning, triggerScan,
  } = useOpsLogBrowser(props);
  const [settings, setSettings] = useState<AiOpsSettings>(initialSettings);
  const [savingSettings, setSavingSettings] = useState(false);
  const [editingProvider, setEditingProvider] = useState(
    initialSettings.providerId ?? "",
  );
  const [analysisPaused, setAnalysisPaused] = useState(storedProvider?.approved === false);
  const [executing, setExecuting] = useState<string | null>(null);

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
    await Promise.all([reload(), remoteId && reloadExtra()]);
  }, [remoteId, reloadExtra, reload]);

  const executeAction = useCallback(
    async (logId: string, actionId: string) => {
      if (!canManage) return;
      setExecuting(actionId);
      try {
        const body = await api.post<{ result: { ok: boolean; executed: boolean; action?: AiOpsExecutedAction; errorMessage?: string } }>(
          `/api/ai/ops/logs/${encodeURIComponent(logId)}/execute`,
          { actionId },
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
            : (body.result.errorMessage ?? t("aiOpsPage.actions.executeFailed")),
        );
        await reloadSelection();
      } catch (error) {
        addToast("error", describeFailure(t("aiOpsPage.actions.executeFailed"), error));
      } finally {
        setExecuting(null);
      }
    },
    [canManage, addToast, t, reloadSelection, setExtra, setLogs],
  );

  useResourcePolling({
    key: String(remoteId),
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
            // After a page turn that failed, the page on screen is the one to refresh.
            onReload={() => { if (loadingLogs || targetPage === logsPage) void reloadSelection(); else browse(logsPage); }}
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
            ? { label: t("aiOpsPage.paused.approve"), onClick: () => void saveSettings(true), disabled: savingSettings }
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
        onPrevious={() => browse(logsPage - 1)}
        onNext={() => browse(logsPage + 1)}
        t={t}
      />
      {extraError && <Notice tone="danger">{extraError}</Notice>}
      {selectedLog && (
        <AiOpsDetailSection
          selectedLog={selectedLog}
          canManage={canManage}
          executing={executing}
          onExecuteAction={(logId, actionId) => void executeAction(logId, actionId)}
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
