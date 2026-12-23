"use client";

import { ChevronRight } from "@/components/icons";
import { Badge, InlineLoading, Notice } from "@/components/ui-primitives";
import { formatBytes } from "@/lib/format/bytes";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import { StorageNodeIcon } from "./file-entry-icons";

/** A storage node as the files page lists it. */
export type DestinationNode = {
	id: string;
	name: string;
	driver: string;
	canWrite?: boolean;
	healthStatus?: string | null;
	teamName?: string | null;
};

type Quotas = { nodes: Array<{ id: string; remainingBytes: string | null }> };

/** Why a node cannot take files now, said before anything is pressed; null when it can. */
export function destinationRefusal(
	t: (key: string, vars?: Record<string, string | number>) => string,
	node: DestinationNode,
	remainingBytes: string | null | undefined,
): string | null {
	if (node.healthStatus === "UNHEALTHY") return t("filesPage.transfer.offline");
	if (remainingBytes === "0") return t("filesPage.transfer.quotaFull");
	return null;
}

export function useDestinationQuotas() {
	const { t } = useI18n();
	const quotas = useApiResource<Quotas>({
		key: "transfer-destinations",
		fetcher: (signal) => api.get<Quotas>("/api/files/destinations", { signal }),
		errorFallback: t("common.requestFailed"),
	});
	const remaining = new Map((quotas.data?.nodes ?? []).map((node) => [node.id, node.remainingBytes]));
	return { remaining, loading: quotas.loading, error: quotas.error };
}

/**
 * The top level of the "copy to" and "move to" picker: every storage node of the customer the person may write to,
 * the one the items are on first. A node that cannot take them says why and cannot be opened.
 */
export function DestinationNodeList({ nodes, currentNodeId, onOpen }: {
	nodes: DestinationNode[];
	currentNodeId: string;
	onOpen: (nodeId: string) => void;
}) {
	const { t } = useI18n();
	const { remaining, loading, error } = useDestinationQuotas();
	const writable = nodes.filter((node) => node.canWrite !== false);
	const ordered = [...writable.filter((node) => node.id === currentNodeId), ...writable.filter((node) => node.id !== currentNodeId)];
	return (
		<div className="flex flex-col gap-3">
			<p className="text-sm text-[var(--text-secondary)]">{t("filesPage.transfer.locationsHint")}</p>
			{error ? <Notice tone="warning">{error}</Notice> : null}
			<ul data-inset className="max-h-80 min-h-40 overflow-y-auto" aria-busy={loading}>
				{ordered.map((node) => {
					const left = remaining.get(node.id);
					const refusal = destinationRefusal(t, node, left);
					const kind = getStorageDriverLabel(t, node.driver);
					return (
						<li key={node.id} className="border-b border-[var(--border-subtle)] last:border-b-0">
							<button type="button" disabled={Boolean(refusal)} onClick={() => onOpen(node.id)}
								className="flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:hover:bg-transparent">
								<StorageNodeIcon driver={node.driver} size={20} />
								<span className="min-w-0 flex-1">
									<span className="flex flex-wrap items-center gap-1.5">
										<span className="break-all font-medium text-[var(--text-primary)]">{node.name}</span>
										{node.id === currentNodeId ? <Badge tone="accent">{t("filesPage.transfer.current")}</Badge> : null}
										{node.healthStatus === "UNHEALTHY" ? <Badge tone="danger">{t("filesPage.transfer.offlineBadge")}</Badge> : null}
									</span>
									<span className="block text-xs text-[var(--text-muted)]">
										{[node.teamName, kind, left ? t("filesPage.transfer.free", { size: formatBytes(left) }) : null].filter(Boolean).join(" · ")}
									</span>
									{refusal ? <span className="mt-0.5 block text-xs text-[var(--danger)]">{refusal}</span> : null}
								</span>
								{refusal ? null : <ChevronRight size={16} className="shrink-0 text-[var(--text-muted)]" aria-hidden />}
							</button>
						</li>
					);
				})}
				{loading && !ordered.length ? <li><InlineLoading label={t("common.loading")} className="p-3" /></li> : null}
			</ul>
			{ordered.length <= 1 ? <p className="text-xs text-[var(--text-muted)]">{t("filesPage.transfer.noWritable")}</p> : null}
		</div>
	);
}
