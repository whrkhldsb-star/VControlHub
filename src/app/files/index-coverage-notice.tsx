"use client";

import { useRouter } from "next/navigation";
import { redirectForSession } from "@/lib/http/redirect-for-session";
import { useRef, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { RefreshCw } from "@/components/icons";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";

import { api } from "@/lib/http/api-client";
import { useSessionGate } from "@/lib/auth/session-context";
import type { RecursiveIndexStopReason } from "@/lib/storage/client";

export type ReindexFolderResult =
  | {
      ok: true;
      directories: number;
      created: number;
      updated: number;
      deleted: number;
      /** Part of the tree was not listed: a limit was reached or a folder failed. The index may be incomplete. */
      partial: boolean;
      reasons: RecursiveIndexStopReason[];
      errorCount: number;
      /** The first failure, for the notice. */
      firstError?: string;
    }
  | { ok: false; error: string };

/**
 * "These results come from the file index, and the index may be partial".
 *
 * A filename search over all files (like the media library and a shared folder's list) reads the index,
 * which only holds folders that were opened or indexed before. The page used to present whatever the index
 * had as the answer. This says where the results come from and offers the fix in place: index this folder
 * (or every node) with its subfolders now. When that run itself stops at its limit, it says so too.
 */
export function IndexCoverageNotice({
  nodeId,
  path,
  onIndexed,
  className,
}: {
  /** Without a node, every storage node the user can read is indexed. */
  nodeId?: string;
  path?: string;
  /** Called after a run that changed nothing is still a run: the caller may want to search again. */
  onIndexed?: (result: Extract<ReindexFolderResult, { ok: true }>) => void;
  className?: string;
}) {
  const { t } = useI18n();
  const { currentTeamId } = useSessionGate();
  const router = useRouter();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ReindexFolderResult | null>(null);
  const runningRef = useRef(false);

  const run = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setResult(null);
    try {
      const next = await api.post<ReindexFolderResult>("/api/files/reindex", { nodeId, path }, { expectedTeamId: currentTeamId });
      setResult(next);
      if (next.ok) onIndexed?.(next);
    } catch (error) {
      if (redirectForSession(error, router)) return;
      setResult({ ok: false, error: error instanceof Error && error.message ? error.message : t("filesPage.indexCoverage.failed") });
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };

  return (
    <div className={className}>
      <Notice tone="info" compact>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span>{t(nodeId ? "filesPage.indexCoverage.notice" : "filesPage.indexCoverage.noticeAll")}</span>
          <ActionButton
            type="button"
            size="sm"
            variant="secondary"
            disabled={running}
            onClick={() => void run()}
            icon={<RefreshCw size={14} aria-hidden className={running ? "animate-spin" : ""} />}
            className="shrink-0"
          >
            {running ? t("filesPage.indexCoverage.running") : t("filesPage.indexCoverage.action")}
          </ActionButton>
        </div>
      </Notice>
      {result && !result.ok ? (
        <Notice tone="danger" compact className="mt-2">{result.error}</Notice>
      ) : null}
      {result?.ok && !result.partial ? (
        <Notice tone="success" compact className="mt-2">
          {t("filesPage.indexCoverage.done", { directories: result.directories, created: result.created })}
        </Notice>
      ) : null}
      {result?.ok && result.partial ? (
        <Notice tone="warning" compact className="mt-2">
          {(!result.errorCount || result.reasons?.some(reason => reason !== "errors")) &&
            t(result.reasons?.includes("depthLimit") ? "filesPage.indexCoverage.partialDepth" : "filesPage.indexCoverage.partialLimit", { directories: result.directories })}
          {result.errorCount > 0 && <span className="block">{t("filesPage.indexCoverage.partialErrors", { directories: result.directories, errors: result.errorCount })}</span>}
          {result.firstError ? <span className="mt-1 block break-words text-xs">{result.firstError}</span> : null}
        </Notice>
      ) : null}
    </div>
  );
}
