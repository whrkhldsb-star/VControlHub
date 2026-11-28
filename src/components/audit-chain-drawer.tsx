"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { RefreshCw } from "@/components/icons";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Dialog } from "@/components/ui/dialog";
import { KeyValueList } from "@/components/ui/key-value";
import { Badge, InlineLoading, Notice } from "@/components/ui-primitives";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { formatDateTime } from "@/lib/datetime/format";
import { getErrorMessage } from "@/lib/http/error-message";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import { commandRequestHref, deploymentRunHref } from "@/lib/ui/deep-links";
import type { AuditEvidenceChainDTO } from "@/lib/audit/chain-service";

const STATUS_TONE: Record<string, StatusTone> = {
	PENDING_APPROVAL: "warning",
	APPROVED: "accent",
	RUNNING: "accent",
	CANCELLING: "warning",
	COMPLETED: "success",
	FAILED: "danger",
	REJECTED: "danger",
	CANCELLED: "neutral",
	PENDING: "warning",
	OPEN: "warning",
	IN_PROGRESS: "accent",
	RESOLVED: "success",
	CLOSED: "neutral",
};

const RISK_TONE: Record<string, StatusTone> = {
	low: "success",
	medium: "info",
	high: "warning",
	critical: "danger",
};

const SEVERITY_TONE: Record<string, StatusTone> = {
	INFO: "accent",
	WARNING: "warning",
	CRITICAL: "danger",
};

type FetchState = {
	key: string;
	chain: AuditEvidenceChainDTO | null;
	error: string | null;
	loading: boolean;
};

export type AuditChainDrawerProps = {
	commandRequestId: string | null;
	open: boolean;
	onClose: () => void;
};

function actorLabel(actor: { username: string; displayName: string | null } | null | undefined): string {
	if (!actor) return "—";
	return actor.displayName ? `${actor.displayName} (${actor.username})` : actor.username;
}

export function AuditChainDrawer({
	commandRequestId,
	open,
	onClose,
}: AuditChainDrawerProps) {
	const { t, locale } = useI18n();
	const closeButtonRef = useRef<HTMLButtonElement | null>(null);
	const abortRef = useRef<AbortController | null>(null);
	const [attempt, setAttempt] = useState(0);
	const requestKey = open && commandRequestId ? `${commandRequestId}:${attempt}` : "";
	const [state, setState] = useState<FetchState>({
		key: "",
		chain: null,
		error: null,
		loading: false,
	});

	const fetchChain = useCallback(async (id: string, key: string) => {
		abortRef.current?.abort();
		const controller = new AbortController();
		abortRef.current = controller;
		setState((prev) => ({
			key,
			chain: prev.key === key ? prev.chain : null,
			error: null,
			loading: true,
		}));
		try {
			const data = await csrfFetch<{ chain: AuditEvidenceChainDTO }>(
				`/api/audit/chain?commandRequestId=${encodeURIComponent(id)}`,
				{ signal: controller.signal },
			);
			if (controller.signal.aborted) return;
			setState({ key, chain: data.chain ?? null, error: null, loading: false });
		} catch (err) {
			if (controller.signal.aborted) return;
			setState({
				key,
				chain: null,
				error: getErrorMessage(err, t("audit.chain.loadError")),
				loading: false,
			});
		} finally {
			if (abortRef.current === controller) {
				abortRef.current = null;
			}
		}
	}, [t]);

	useEffect(() => {
		if (!requestKey || !commandRequestId) return;
		const timer = window.setTimeout(() => {
			void fetchChain(commandRequestId, requestKey);
		}, 0);
		return () => {
			window.clearTimeout(timer);
			abortRef.current?.abort();
			abortRef.current = null;
		};
	}, [commandRequestId, requestKey, fetchChain]);

	if (!open || !commandRequestId) return null;

	const isCurrent = state.key === requestKey;
	const loading = !isCurrent || state.loading;
	const chain = isCurrent ? state.chain : null;
	const error = isCurrent ? state.error : null;

	const haltReasonLabel = (reason: string) => {
		const key = `audit.chain.haltReason.${reason}`;
		const translated = t(key);
		return translated === key ? reason : translated;
	};

	return (
		<Dialog
			open={open}
			onClose={onClose}
			placement="drawer"
			size="xl"
			eyebrow={t("audit.chain.eyebrow")}
			title={chain?.commandRequest.title || t("audit.chain.title")}
			description={<span className="font-mono text-xs">{commandRequestId}</span>}
			closeButtonRef={closeButtonRef}
			initialFocusRef={closeButtonRef}
			footer={
				<>
					<ActionButton
						variant="secondary"
						icon={<RefreshCw aria-hidden />}
						disabled={loading}
						onClick={() => setAttempt((n) => n + 1)}
					>
						{t("audit.refresh")}
					</ActionButton>
					<ButtonLink href={commandRequestHref(commandRequestId)} variant="primary">
						{t("audit.chain.openRequest")}
					</ButtonLink>
				</>
			}
		>
			<div className="space-y-5" aria-busy={loading}>
				{error ? (
					<Notice
						tone="danger"
						action={{ label: t("common.retry"), onClick: () => setAttempt((n) => n + 1) }}
					>
						{error}
					</Notice>
				) : null}

				{loading && !chain ? (
					<InlineLoading label={t("audit.chain.loading")} />
				) : null}

				{chain ? (
					<>
						{/* 1. Command Request & Rollout / Policy Evidence */}
						<section aria-label={t("audit.chain.section.command")} className="space-y-3">
							<div className="flex flex-wrap items-center gap-2">
								<StatusBadge tone={STATUS_TONE[chain.commandRequest.status] ?? "neutral"}>
									{getDomainStatusLabel(t, chain.commandRequest.status)}
								</StatusBadge>
								{chain.commandRequest.riskLevel ? (
									<StatusBadge tone={RISK_TONE[chain.commandRequest.riskLevel] ?? "neutral"}>
										{chain.commandRequest.riskLevel}
									</StatusBadge>
								) : null}
								<Badge>{chain.commandRequest.origin}</Badge>
								{chain.commandRequest.canaryFirst ? (
									<Badge tone="accent">{t("audit.chain.rollout.canary")}</Badge>
								) : null}
								{chain.commandRequest.stopOnFailure ? (
									<Badge tone="warning">{t("audit.chain.rollout.stopOnFailure")}</Badge>
								) : null}
								<Badge>{t("audit.chain.rollout.concurrency", { count: chain.commandRequest.maxConcurrency })}</Badge>
							</div>

							{chain.commandRequest.haltReason ? (
								<Notice tone="warning" compact>
									<strong>{t("audit.chain.rollout.halted")}</strong>{" "}
									{haltReasonLabel(chain.commandRequest.haltReason)}
									{chain.commandRequest.haltedAt
										? ` · ${formatDateTime(chain.commandRequest.haltedAt, locale)}`
										: ""}
								</Notice>
							) : null}

							<KeyValueList
								columns={2}
								items={[
									{ label: t("audit.chain.field.requester"), value: actorLabel(chain.commandRequest.requester) },
									{ label: t("audit.chain.field.createdAt"), value: formatDateTime(chain.commandRequest.createdAt, locale) },
									...(chain.commandRequest.decisionSource
										? [{ label: t("audit.chain.field.decisionSource"), value: chain.commandRequest.decisionSource, mono: true }]
										: []),
									...(chain.commandRequest.reason
										? [{ label: t("audit.chain.field.reason"), value: chain.commandRequest.reason, wide: true }]
										: []),
								]}
							/>

							{chain.commandRequest.policyEvidence?.overridden ? (
								<div data-inset className="space-y-1.5 px-3 py-2.5 text-xs">
									<div className="font-medium text-[var(--text-primary)]">
										{t("audit.chain.policy.overridden", {
											effective: chain.commandRequest.policyEvidence.effectivePolicy,
										})}
									</div>
									<ul className="space-y-1 text-[var(--text-muted)]">
										{chain.commandRequest.policyEvidence.rules.map((rule) => (
											<li key={rule.id} className="font-mono">
												{rule.scope}
												{rule.serverTag ? ` · tag:${rule.serverTag}` : ""}
												{` · v${rule.version}`}
											</li>
										))}
									</ul>
								</div>
							) : null}

							<div>
								<div className="mb-1 text-xs font-medium text-[var(--text-muted)]">
									{t("audit.chain.field.commandBody")}
								</div>
								{chain.commandRequest.commandHidden ? (
									<Notice tone="info" compact>{t("audit.chain.commandHidden")}</Notice>
								) : (
									<pre
										tabIndex={0}
										data-inset
										className="max-h-40 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
									>
										{chain.commandRequest.command}
									</pre>
								)}
							</div>
						</section>

						{/* 2. AI Origin & Config Change / Rollback */}
						{chain.aiOrigin ? (
							<section aria-label={t("audit.chain.section.aiOrigin")} className="space-y-3 border-t border-[var(--border-subtle)] pt-4">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<h3 className="ui-title-caption">{t("audit.chain.section.aiOrigin")}</h3>
									<div className="flex flex-wrap items-center gap-1.5">
										<Badge>{chain.aiOrigin.actionType}</Badge>
										<StatusBadge tone={STATUS_TONE[chain.aiOrigin.status] ?? "neutral"} size="sm">
											{getDomainStatusLabel(t, chain.aiOrigin.status)}
										</StatusBadge>
									</div>
								</div>
								<KeyValueList
									columns={2}
									items={[
										{ label: t("audit.chain.ai.actionName"), value: chain.aiOrigin.actionName },
										{ label: t("audit.chain.ai.mode"), value: chain.aiOrigin.modeAtDecision ?? "—", mono: true },
										...(chain.aiOrigin.rollbackOf
											? [{ label: t("audit.chain.ai.rollbackOf"), value: chain.aiOrigin.rollbackOf, mono: true }]
											: []),
									]}
								/>

								{chain.aiOrigin.configChange ? (
									<div data-inset className="space-y-1.5 px-3 py-2.5 text-xs">
										<div className="flex flex-wrap items-center gap-2">
											<span className="font-medium text-[var(--text-primary)]">
												{t("audit.chain.ai.configChange")}
											</span>
											{chain.aiOrigin.configChange.protected ? (
												<StatusBadge tone="danger" size="sm">{t("audit.chain.ai.protectedFile")}</StatusBadge>
											) : null}
										</div>
										<KeyValueList
											columns={1}
											items={[
												{ label: t("audit.detailKey.path"), value: chain.aiOrigin.configChange.path, mono: true },
												...(chain.aiOrigin.configChange.backupId
													? [{ label: t("audit.chain.ai.backupId"), value: chain.aiOrigin.configChange.backupId, mono: true }]
													: []),
												...(chain.aiOrigin.configChange.beforeSha256
													? [{ label: t("audit.chain.ai.beforeSha"), value: chain.aiOrigin.configChange.beforeSha256.slice(0, 16), mono: true }]
													: []),
												...(chain.aiOrigin.configChange.afterSha256
													? [{ label: t("audit.chain.ai.afterSha"), value: chain.aiOrigin.configChange.afterSha256.slice(0, 16), mono: true }]
													: []),
											]}
										/>
									</div>
								) : null}

								{chain.aiOrigin.rollback ? (
									<div data-inset className="space-y-1.5 px-3 py-2.5 text-xs">
										<div className="font-medium text-[var(--text-primary)]">
											{t("audit.chain.ai.rollbackSummary")}
										</div>
										<KeyValueList
											columns={1}
											items={[
												...(chain.aiOrigin.rollback.sourceActionId
													? [{ label: t("audit.chain.ai.rollbackOf"), value: chain.aiOrigin.rollback.sourceActionId, mono: true }]
													: []),
												...(chain.aiOrigin.rollback.backupId
													? [{ label: t("audit.chain.ai.backupId"), value: chain.aiOrigin.rollback.backupId, mono: true }]
													: []),
												...(chain.aiOrigin.rollback.restoredSha256
													? [{ label: t("audit.chain.ai.restoredSha"), value: chain.aiOrigin.rollback.restoredSha256.slice(0, 16), mono: true }]
													: []),
											]}
										/>
									</div>
								) : null}

								{!chain.aiOrigin.conversationVisible ? (
									<Notice tone="info" compact>{t("audit.chain.ai.conversationPrivate")}</Notice>
								) : chain.aiOrigin.messages.length > 0 ? (
									<div className="space-y-2">
										<div className="text-xs font-medium text-[var(--text-muted)]">
											{chain.aiOrigin.conversationTitle || t("audit.chain.ai.conversationContext")}
										</div>
										<div className="space-y-2">
											{chain.aiOrigin.messages.map((msg) => (
												<div key={msg.id} data-inset className="px-3 py-2 text-xs">
													<div className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
														<span className="font-medium">{msg.role}</span>
														<span>{formatDateTime(msg.createdAt, locale)}</span>
													</div>
													<p className="whitespace-pre-wrap break-words text-[var(--text-secondary)]">
														{msg.content}
													</p>
												</div>
											))}
										</div>
									</div>
								) : null}
							</section>
						) : null}

						{/* 3. Approvals */}
						<section aria-label={t("audit.chain.section.approvals")} className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
							<div className="flex items-center gap-2">
								<h3 className="ui-title-caption">{t("audit.chain.section.approvals")}</h3>
								<Badge>{chain.approvals.count}</Badge>
							</div>
							{!chain.approvals.visible ? (
								<Notice tone="info" compact>{t("audit.chain.approvalsHidden")}</Notice>
							) : chain.approvals.items.length === 0 ? (
								<p className="text-xs text-[var(--text-muted)]">{t("audit.chain.approvalsEmpty")}</p>
							) : (
								<div className="space-y-2">
									{chain.approvals.items.map((approval) => (
										<div key={approval.id} data-inset className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
											<div>
												<span className="font-medium text-[var(--text-primary)]">{actorLabel(approval.approver)}</span>
												{approval.comment ? (
													<p className="mt-0.5 text-[var(--text-secondary)]">{approval.comment}</p>
												) : null}
											</div>
											<div className="flex items-center gap-2">
												<StatusBadge tone={approval.approved ? "success" : "danger"} size="sm">
													{approval.approved ? t("audit.action.approve") : t("audit.action.reject")}
												</StatusBadge>
												<span className="text-[var(--text-muted)]">{formatDateTime(approval.createdAt, locale)}</span>
											</div>
										</div>
									))}
								</div>
							)}
						</section>

						{/* 4. Targets & Masked Output Tails */}
						<section aria-label={t("audit.chain.section.targets")} className="space-y-2.5 border-t border-[var(--border-subtle)] pt-4">
							<div className="flex items-center gap-2">
								<h3 className="ui-title-caption">{t("audit.chain.section.targets")}</h3>
								<Badge>{chain.targets.totalCount}</Badge>
							</div>
							{chain.targets.hiddenTargetCount > 0 ? (
								<Notice tone="info" compact>
									{t("audit.chain.hiddenTargets", { count: chain.targets.hiddenTargetCount })}
								</Notice>
							) : null}
							<div className="space-y-2.5">
								{chain.targets.items.map((target) => {
									const isCanary = chain.commandRequest.canaryFirst && target.dispatchOrder === 0;
									const isSkipped = target.status === "CANCELLED" && Boolean(target.skipReason);
									return (
										<div key={target.id} data-inset className="space-y-2 px-3 py-2.5 text-xs">
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div className="flex flex-wrap items-center gap-1.5">
													<Badge>#{target.dispatchOrder + 1}</Badge>
													<span className="font-medium text-[var(--text-primary)]">
														{target.server.name}
													</span>
													<code className="text-[11px] text-[var(--text-muted)]">
														{target.server.host}:{target.server.port}
													</code>
													{isCanary ? (
														<Badge tone="accent">{t("audit.chain.rollout.canary")}</Badge>
													) : null}
												</div>
												<div className="flex flex-wrap items-center gap-1.5">
													{target.executionChannel ? <Badge>{target.executionChannel}</Badge> : null}
													{target.exitCode !== null ? (
														<Badge>{t("audit.chain.target.exitCode", { code: target.exitCode })}</Badge>
													) : null}
													{isSkipped && target.skipReason ? (
														<StatusBadge tone="warning" size="sm">
															{t("audit.chain.target.skipped", { reason: haltReasonLabel(target.skipReason) })}
														</StatusBadge>
													) : (
														<StatusBadge tone={STATUS_TONE[target.status] ?? "neutral"} size="sm">
															{getDomainStatusLabel(t, target.status)}
														</StatusBadge>
													)}
													{target.outcomeUnknown ? (
														<StatusBadge tone="danger" size="sm">{t("audit.chain.target.outcomeUnknown")}</StatusBadge>
													) : null}
												</div>
											</div>
											{target.stdout ? (
												<pre
													tabIndex={0}
													className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--surface)] px-2.5 py-2 font-mono text-[11px] text-[var(--text-secondary)]"
												>
													{target.stdout}
												</pre>
											) : null}
											{target.stderr ? (
												<pre
													tabIndex={0}
													className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--surface)] px-2.5 py-2 font-mono text-[11px] text-[var(--danger)]"
												>
													{target.stderr}
												</pre>
											) : null}
										</div>
									);
								})}
							</div>
						</section>

						{/* 4b. Execution Logs */}
						{chain.executionLogs.length > 0 ? (
							<section aria-label={t("audit.chain.section.executionLogs")} className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
								<div className="flex items-center gap-2">
									<h3 className="ui-title-caption">{t("audit.chain.section.executionLogs")}</h3>
									<Badge>{chain.executionLogs.length}</Badge>
								</div>
								<div className="space-y-1.5">
									{chain.executionLogs.map((log) => (
										<div key={log.id} data-inset className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
											<span className="break-words text-[var(--text-primary)]">{log.summary}</span>
											<span className="text-[var(--text-muted)]">{formatDateTime(log.createdAt, locale)}</span>
										</div>
									))}
								</div>
							</section>
						) : null}

						{/* 5. Correlated Deployments & Tickets */}
						{chain.deployments.runs.length > 0 || chain.deployments.rollbacks.length > 0 || chain.tickets.length > 0 ? (
							<section aria-label={t("audit.chain.section.related")} className="space-y-2.5 border-t border-[var(--border-subtle)] pt-4">
								<h3 className="ui-title-caption">{t("audit.chain.section.related")}</h3>
								<div className="space-y-2 text-xs">
									{chain.deployments.runs.map((run) => (
										<div key={run.id} data-inset className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
											<Link href={deploymentRunHref(run.id)} className="font-medium text-[var(--accent)] hover:underline">
												{run.templateName || run.id}
											</Link>
											<StatusBadge tone={STATUS_TONE[run.status] ?? "neutral"} size="sm">
												{getDomainStatusLabel(t, run.status)}
											</StatusBadge>
										</div>
									))}
									{chain.deployments.rollbacks.map((rollback) => (
										<div key={rollback.id} data-inset className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
											<Link href={deploymentRunHref(rollback.sourceRunId)} className="font-medium text-[var(--accent)] hover:underline">
												{t("audit.chain.deploymentRollback")} · {rollback.id}
											</Link>
											<StatusBadge tone={STATUS_TONE[rollback.status] ?? "neutral"} size="sm">
												{getDomainStatusLabel(t, rollback.status)}
											</StatusBadge>
										</div>
									))}
									{chain.tickets.map((ticket) => (
										<div key={ticket.id} data-inset className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
											<span className="font-medium text-[var(--text-primary)]">
												{ticket.ticketNo} · {ticket.title}
											</span>
											<StatusBadge tone={STATUS_TONE[ticket.status] ?? "neutral"} size="sm">
												{getDomainStatusLabel(t, ticket.status)}
											</StatusBadge>
										</div>
									))}
								</div>
							</section>
						) : null}

						{/* 6. Correlated Audit Logs */}
						<section aria-label={t("audit.chain.section.auditLogs")} className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
							<div className="flex items-center gap-2">
								<h3 className="ui-title-caption">{t("audit.chain.section.auditLogs")}</h3>
								<Badge>{chain.auditLogs.length}</Badge>
							</div>
							{chain.auditLogs.length === 0 ? (
								<p className="text-xs text-[var(--text-muted)]">{t("audit.chain.auditLogsEmpty")}</p>
							) : (
								<div className="space-y-1.5">
									{chain.auditLogs.map((log) => (
										<div key={log.id} data-inset className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
											<div className="flex flex-wrap items-center gap-2">
												<StatusBadge tone={SEVERITY_TONE[log.severity] ?? "accent"} size="sm">
													{log.severity}
												</StatusBadge>
												<span className="font-mono text-[var(--text-primary)]">{log.action}</span>
												<span className="text-[var(--text-muted)]">{actorLabel(log.actor)}</span>
											</div>
											<span className="text-[var(--text-muted)]">{formatDateTime(log.createdAt, locale)}</span>
										</div>
									))}
								</div>
							)}
						</section>
					</>
				) : null}
			</div>
		</Dialog>
	);
}
