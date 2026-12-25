"use client";

import { redirectForSession } from "@/lib/http/redirect-for-session";
import { useState, useTransition } from "react";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { thrownActionMessage } from "@/lib/http/error-message";

import { FileAgentPairing } from "./file-agent-pairing";
import { useSessionGate } from "@/lib/auth/session-context";
import { api } from "@/lib/http/api-client";
import { useRouter } from "next/navigation";
import { EmptyState } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { StorageNodeEditForm } from "./storage-node-edit-form";
import { StorageNodeDeleteButton } from "./storage-node-delete-button";
import { getStorageAccessLabel, getStorageConnectionLabel, getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { sshFailureKind, type SshFailureKind } from "@/lib/ssh/host-key-error";
import type { StorageNodeFieldValues } from "./storage-node-fields";
import { Badge } from "@/components/ui-primitives";

import { ActionButton } from "@/components/action-button";
import type { Tone } from "@/lib/ui/classes";
type StorageNodeItem = {
  webdavConfig?: StorageNodeFieldValues["webdavConfig"];
  id: string;
  name: string;
  driver: string;
  basePath: string;
  isDefault: boolean;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  serverId?: string | null;
  fileAgent?: { seenAt: string; writable: boolean } | null;
  connectionSummary: string;
  /** Set for a reader who does not manage nodes: the connection details were left out. */
  connectionHidden?: boolean;
  /** Owning customer, shown to administrators. */
  teamName?: string | null;
  directAccess: { mode: string; description: string; href: string | null };
  fileCount: number | string;
  healthStatus?:"UNKNOWN" |"HEALTHY" |"UNHEALTHY" | string | null;
  lastHealthCheckAt?: string | null;
  lastHealthError?: string | null;
  lastHealthLatencyMs?: number | null;
};

export function StorageNodeList({
  nodes,
  servers,
  canManageNodes,
}: {
  nodes: StorageNodeItem[];
  servers: Array<{ id: string; name: string; host: string }>;
  canManageNodes: boolean;
}) {
  const { t } = useI18n();
  if (nodes.length === 0) {
    return <EmptyState variant="boxed">{t("storagePage.list.empty")}</EmptyState>;
  }

  return (
    <div className="space-y-4">
      {nodes.map((node) => (
        <StorageNodeCard key={node.id} node={node} servers={servers} canManageNodes={canManageNodes} />
      ))}
    </div>
  );
}

function getHealthPresentation(status: string | null | undefined, t: (k: string, vars?: Record<string, string | number>) => string): { label: string; tone: Tone } {
  switch (status) {
    case"HEALTHY":
      return { label: t("storagePage.list.health"), tone:"success" };
    case"UNHEALTHY":
      return { label: t("storagePage.list.error"), tone:"danger" };
    default:
      return { label: t("storagePage.list.unchecked"), tone:"neutral" };
  }
}

const healthFailureLabel: Record<SshFailureKind, string> = {
  timeout: "storagePage.list.healthFailure.timeout",
  unreachable: "storagePage.list.healthFailure.unreachable",
  host_key: "storagePage.list.healthFailure.hostKey",
  authentication: "storagePage.list.healthFailure.authentication",
};

/** A failed probe in words, as transfers and sync give it; the SSH message itself stays under Technical details. */
function HealthFailure({ text }: { text: string }) {
  const { t } = useI18n();
  const kind = sshFailureKind(text);
  if (!kind) return <p className="mt-2 text-xs text-[var(--warning)]">{text}</p>;
  return (
    <div className="mt-2 break-words text-xs">
      <p className="text-[var(--warning)]">{t(healthFailureLabel[kind])}</p>
      <details className="mt-1">
        <summary className="cursor-pointer">{t("storagePage.syncTechnicalDetails")}</summary>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
      </details>
    </div>
  );
}

function formatHealthTime(value: string | null | undefined, locale: "zh" | "en") {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, locale, value);
}

function StorageNodeCard({
  node,
  servers,
  canManageNodes,
}: {
  node: StorageNodeItem;
  servers: Array<{ id: string; name: string; host: string }>;
  canManageNodes: boolean;
}) {
  const { t, locale } = useI18n();
  const router = useRouter();
  const { currentTeamId } = useSessionGate();
  const [editing, setEditing] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [isPending, startTransition] = useTransition();
  const health = getHealthPresentation(node.healthStatus, t);
  const capabilities = findStorageDriverCapabilities(node.driver);
  const connection = capabilities?.serverBinding === "file-share"
    ? servers.find(server => server.id === node.serverId)?.name
    : getStorageConnectionLabel(t, node);
  const sourceLabel = node.serverId
      ? t("storagePage.list.source.serverBound")
      : capabilities?.transport === "filesystem" && node.isDefault
        ? t("storagePage.list.source.localDefault")
        : t("storagePage.list.source.manual");

  function handleHealthCheck() {
    setMessage(null);
    startTransition(async () => {
      try {
        const result = await api.post<{ success: string; health: { healthStatus: string } }>(
          `/api/storage/nodes/${encodeURIComponent(node.id)}/health`, {}, { expectedTeamId: currentTeamId },
        );
        setMessage({ text: result.success, ok: result.health.healthStatus === "HEALTHY" });
        router.refresh();
      } catch (error) {
        if (redirectForSession(error, router)) return;
        const text = thrownActionMessage(error, t, t("storagePage.list.checkFailed"));
        if (text) setMessage({ text, ok: false });
      }
    });
  }

  return (
    <article data-inset>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="ui-title-section">{node.name}</h3>
            {node.teamName ? <Badge tone="neutral">{node.teamName}</Badge> : null}
          </div>
          {!node.connectionHidden && connection && <p className="mt-2 break-all text-sm leading-7 text-[var(--text-secondary)]">{connection}</p>}
        </div>
          <div className="flex items-center gap-2">
            <StatusBadge tone="neutral" size="md">
              {sourceLabel}
            </StatusBadge>
            <Badge tone="success">
              {node.isDefault ? t("storagePage.list.defaultNode") : getStorageDriverLabel(t, node.driver)}
          </Badge>
          {canManageNodes ? (
            <>
              <ActionButton
                variant={editing ? "outline" : "secondary"}
                square
                aria-pressed={editing}
                onClick={() => setEditing((prev) => !prev)}
                title={editing ? t("storagePage.list.collapse") : t("storagePage.list.edit")}
                aria-label={editing ? t("storagePage.list.collapse") : t("storagePage.list.edit")}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>
              </ActionButton>
              {!editing && !node.isDefault ? (
                <StorageNodeDeleteButton storageNodeId={node.id} nodeName={node.name} fileCount={node.fileCount} />
              ) : null}
            </>
          ) : null}
        </div>
      </div>
      <p className="mt-3 text-sm text-[var(--text-primary)]">
        {node.directAccess.href ? (
          <a href={node.directAccess.href} target="_blank" rel="noopener noreferrer" className="underline decoration-[var(--color-action)]/30 underline-offset-2 hover:text-[var(--text-primary)]">
            {getStorageAccessLabel(t, node.driver, node.directAccess.mode)}
          </a>
        ) : (
          getStorageAccessLabel(t, node.driver, node.directAccess.mode)
        )}
      </p>
      <div data-inset className="mt-4 p-4 text-sm text-[var(--text-secondary)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={health.tone} size="sm">{health.label}</StatusBadge>
            <span>{t("storagePage.list.lastChecked")}{t("common.colon")}{formatHealthTime(node.lastHealthCheckAt, locale)}</span>
            {node.lastHealthLatencyMs != null ? <span>{t("storagePage.list.latencyMs", { latency: node.lastHealthLatencyMs })}</span> : null}
          </div>
          {canManageNodes ? (
            <ActionButton size="sm" variant="secondary" onClick={handleHealthCheck} loading={isPending}>
              {isPending ? t("storagePage.list.checking") : t("storagePage.list.checkNow")}
            </ActionButton>
          ) : null}
        </div>
        {node.lastHealthError ? <HealthFailure text={node.lastHealthError} /> : null}
        {message ? <p className={`mt-2 text-xs ${message.ok ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>{message.text}</p> : null}
      </div>
      <p className="mt-2 text-xs text-[var(--text-muted)]">{t("storagePage.list.registeredFiles", { count: node.fileCount })}</p>

      {canManageNodes && capabilities?.serverBinding === "file-share" && (
        <>
          <p className="mt-2 text-xs text-[var(--text-muted)]">{node.fileAgent
            ? t("storagePage.agent.lastContact", { time: formatHealthTime(node.fileAgent.seenAt, locale),
              access: t(node.fileAgent.writable ? "storagePage.agent.readWrite" : "storagePage.agent.readOnly") })
            : t("storagePage.agent.waiting")}</p>
          <FileAgentPairing nodeId={node.id} />
        </>
      )}
    {editing ? (
      <div className="mt-4">
        <StorageNodeEditForm node={node} servers={servers} />
      </div>
    ) : null}
    </article>
  );
}
