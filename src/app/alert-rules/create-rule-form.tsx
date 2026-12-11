"use client";

import { useEffect, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { CheckboxField, Chip, FormField, Notice } from "@/components/ui-primitives";
import { NumberInput } from "@/components/ui/number-input";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import { isCapacityMetric, type PlaybookOption, type ServerOption, type AlertRule } from "./alert-rule-types";
import { getErrorMessage } from "@/lib/http/error-message";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

const selectClass = UI_INPUT;

/**
 * A capacity forecast counts the days left until a resource reaches 85%: the alarming direction is *down*.
 * The usage default (>= 85) on such a metric read "fire while more than 85 days remain", that is, always on
 * healthy hosts and never on the ones about to fill up.
 */
export const CAPACITY_RULE_DEFAULTS = { operator: "lte", threshold: 14 } as const;
export const USAGE_RULE_DEFAULTS = { operator: "gte", threshold: 85 } as const;

/** Email and Telegram deliver to the platform's own recipients (lib/alert/channel-grants.ts). */
const PLATFORM_CHANNELS = ["email", "telegram"];

export function CreateRuleForm({
	servers,
	playbooks,
	onClose,
	initialRule,
	canUsePlatformChannels = true,
}: {
	servers: ServerOption[];
	playbooks: PlaybookOption[];
	onClose: () => void;
	/** Editing an existing rule (A8-04): the same form, saved through PATCH so incidents keep their rule. */
	initialRule?: AlertRule;
	/**
	 * A platform administrator may route a rule to email and Telegram. For a customer the server refuses
	 * them, so their tiles are not offered; a rule an administrator already routed there still shows them.
	 */
	canUsePlatformChannels?: boolean;
}) {
	const { t } = useI18n();
	const [name, setName] = useState(initialRule?.name ?? "");
	const [metric, setMetric] = useState(initialRule?.metric ?? "cpu_usage");
	const [operator, setOperator] = useState(initialRule?.operator ?? "gte");
	const [threshold, setThreshold] = useState(initialRule?.threshold ?? 85);
	const [durationSeconds, setDurationSeconds] = useState(initialRule?.durationSeconds ?? 0);
	// Percent metrics stay 0–100 in the UI; network/load/capacity use the API max (100000).
	const percentMetrics = new Set([
		"cpu_usage",
		"mem_usage",
		"disk_usage",
		"swap_usage",
	]);
	const thresholdMax = percentMetrics.has(metric) ? 100 : 100_000;
	const [selectedServerIds, setSelectedServerIds] = useState<string[]>(initialRule?.serverIds ?? []);
	const [selectedPlaybookIds, setSelectedPlaybookIds] = useState<string[]>(initialRule?.playbookIds ?? []);
	const [cooldown, setCooldown] = useState(initialRule?.cooldownMinutes ?? 30);
	const [escalationMinutes, setEscalationMinutes] = useState(initialRule?.escalationMinutes ?? 30);
	const [onCallUserIdsText, setOnCallUserIdsText] = useState((initialRule?.onCallUserIds ?? []).join("\n"));
	const [silenceWindowsText, setSilenceWindowsText] = useState((initialRule?.silenceWindows ?? []).join("\n"));
	const [channels, setChannels] = useState<string[]>(initialRule?.notifyChannels ?? ["in_app"]);
	// On-call people are picked from the directory instead of pasted as ids (A8-04);
	// a directory the viewer may not read keeps the text area.
	const [directory, setDirectory] = useState<Array<{ id: string; label: string }> | null>(null);
	const [directoryError, setDirectoryError] = useState(false);
	const [directoryAttempt, setDirectoryAttempt] = useState(0);
	useEffect(() => {
		let cancelled = false;
		csrfFetch<{ users?: Array<{ id: string; username: string; displayName?: string | null }> }>("/api/users?pageSize=100")
			.then((data) => {
				if (cancelled) return;
				setDirectoryError(false);
				setDirectory((data.users ?? []).map((user) => ({ id: user.id, label: user.displayName ? `${user.displayName} (@${user.username})` : `@${user.username}` })));
			})
			.catch((err) => {
				if (!cancelled) {
					setDirectory([]);
					// 401/403 is the expected fallback when an alert manager does not have user:read;
					// only surface a retryable error on network / 5xx failures.
					const status = typeof err === "object" && err !== null && "status" in err ? Number((err as { status?: unknown }).status) : null;
					setDirectoryError(status !== 401 && status !== 403);
				}
			});
		return () => { cancelled = true; };
	}, [directoryAttempt]);
	const onCallUserIds = onCallUserIdsText.split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean);
	const [webhookUrl, setWebhookUrl] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const [dirty, setDirty] = useState(false);
	const { requestDiscard, discardDialog } = useUnsavedChangesGuard({
		dirty,
		onDiscard: onClose,
	});

	// Channels a customer cannot pick, but that an administrator put on this rule. The server refuses a
	// customer's save that carries them, so they can be taken off here (and not put back), and the form says so.
	const grantedPlatformChannels = canUsePlatformChannels
		? []
		: PLATFORM_CHANNELS.filter((channel) => initialRule?.notifyChannels.includes(channel));
	const heldPlatformChannels = grantedPlatformChannels.filter((channel) => channels.includes(channel));
	const channelTiles = [
		{ key: "in_app", i18nKey: "alertRulesPage.channel.in_app" },
		{ key: "email", i18nKey: "alertRulesPage.channel.email" },
		{ key: "telegram", i18nKey: "alertRulesPage.channel.telegram" },
		{ key: "webhook", i18nKey: "alertRulesPage.channel.webhook" },
	].filter(({ key }) => canUsePlatformChannels || !PLATFORM_CHANNELS.includes(key) || grantedPlatformChannels.includes(key));
	const capacityMetric = isCapacityMetric(metric);
	const invertedCapacityRule = capacityMetric && (operator === "gt" || operator === "gte");

	const toggleChannel = (ch: string) => {
		setDirty(true);
		setChannels((prev) => {
			if (prev.includes(ch)) {
				// Keep at least one channel so POST never sends notifyChannels:[].
				if (prev.length <= 1) return prev;
				return prev.filter((c) => c !== ch);
			}
			return [...prev, ch];
		});
	};
	const toggleServer = (serverId: string) => {
		setDirty(true);
		setSelectedServerIds((prev) =>
			prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId],
		);
	};
	const togglePlaybook = (playbookId: string) => {
		setDirty(true);
		setSelectedPlaybookIds((prev) =>
			prev.includes(playbookId)
				? prev.filter((id) => id !== playbookId)
				: [...prev, playbookId],
		);
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		const silenceWindows = silenceWindowsText
			.split(/[\n,，]+/)
			.map((item) => item.trim())
			.filter(Boolean);
		const invalidWindow = silenceWindows.find((win) => {
			const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(win);
			if (!match) return true;
			const [, sh, sm, eh, em] = match;
			const startH = Number(sh);
			const startM = Number(sm);
			const endH = Number(eh);
			const endM = Number(em);
			if (startH > 23 || startM > 59 || endH > 23 || endM > 59) return true;
			return startH === endH && startM === endM;
		});
		if (invalidWindow) {
			setError(t("alertRulesPage.createForm.silenceWindowInvalid", { value: invalidWindow }));
			return;
		}
		setSubmitting(true);
		setError(null);
		try {
			if (channels.length === 0) {
				setError(t("alertRulesPage.createForm.error"));
				return;
			}
			const isOfflineMetric = metric === "server_offline";
			// Offline rules compare value 1/0; hidden UI defaults (gte/85) would never fire.
			const resolvedOperator = isOfflineMetric ? "eq" : operator;
			const resolvedThreshold = isOfflineMetric ? 1 : Math.min(threshold, thresholdMax);
			await csrfFetch("/api/alert-rules", {
				method: initialRule ? "PATCH" : "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					...(initialRule ? { id: initialRule.id } : {}),
					name,
					metric,
					operator: resolvedOperator,
					threshold: resolvedThreshold,
					durationSeconds,
					serverIds: selectedServerIds,
					playbookIds: selectedPlaybookIds,
					notifyChannels: channels,
					cooldownMinutes: cooldown,
					escalationMinutes,
					onCallUserIds: onCallUserIdsText.split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean),
					silenceWindows,
					webhookUrl:
						channels.includes("webhook") && webhookUrl.trim()
							? webhookUrl.trim()
							: undefined,
				}),
			});
			setDirty(false);
			onClose();
		} catch (err) {
			setError(getErrorMessage(err, t("alertRulesPage.createForm.error")));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<form onSubmit={handleSubmit}
			onChangeCapture={() => setDirty(true)} className="space-y-4">

			<FormField label={t("alertRulesPage.createForm.name")} htmlFor="alertRuleName">
				<input
					id="alertRuleName"
					value={name}
					onChange={(e) => setName(e.target.value)}
					required
					placeholder={t("alertRulesPage.createForm.namePlaceholder")}
					className={UI_INPUT}
				/>
			</FormField>

			<div className="grid gap-3 sm:grid-cols-3">
				<FormField label={t("alertRulesPage.createForm.metric")} htmlFor="alertRuleMetric">
					<select
						id="alertRuleMetric"
						value={metric}
						onChange={(e) => {
							const next = e.target.value;
							setMetric(next);
							const nextMax = percentMetrics.has(next) ? 100 : 100_000;
							if (isCapacityMetric(next) !== isCapacityMetric(metric)) {
								// Days remaining and a usage level alarm in opposite directions: start each from its own default.
								const defaults = isCapacityMetric(next) ? CAPACITY_RULE_DEFAULTS : USAGE_RULE_DEFAULTS;
								setOperator(defaults.operator);
								setThreshold(defaults.threshold);
							} else {
								setThreshold((prev) => Math.min(prev, nextMax));
							}
						}}
						className={selectClass}
					>
						<option value="cpu_usage">{t("alertRulesPage.createForm.metric.cpu_usage")}</option>
						<option value="mem_usage">{t("alertRulesPage.createForm.metric.mem_usage")}</option>
						<option value="disk_usage">{t("alertRulesPage.createForm.metric.disk_usage")}</option>
						<option value="server_offline">{t("alertRulesPage.createForm.metric.server_offline")}</option>
						<option value="network_in">{t("alertRulesPage.createForm.metric.network_in")}</option>
						<option value="network_out">{t("alertRulesPage.createForm.metric.network_out")}</option>
						<option value="load_avg">{t("alertRulesPage.createForm.metric.load_avg")}</option>
						<option value="swap_usage">{t("alertRulesPage.createForm.metric.swap_usage")}</option>
						<option value="capacity_cpu_days">{t("alertRulesPage.createForm.metric.capacity_cpu_days")}</option>
						<option value="capacity_mem_days">{t("alertRulesPage.createForm.metric.capacity_mem_days")}</option>
						<option value="capacity_disk_days">{t("alertRulesPage.createForm.metric.capacity_disk_days")}</option>
					</select>
				</FormField>
				{metric !== "server_offline" && (
					<FormField label={t("alertRulesPage.createForm.operator")} htmlFor="alertRuleOperator">
						<select
							id="alertRuleOperator"
							value={operator}
							onChange={(e) => setOperator(e.target.value)}
							className={selectClass}
						>
							<option value="gt">{t("alertRulesPage.createForm.operator.gt")}</option>
							<option value="gte">{t("alertRulesPage.createForm.operator.gte")}</option>
							<option value="lt">{t("alertRulesPage.createForm.operator.lt")}</option>
							<option value="lte">{t("alertRulesPage.createForm.operator.lte")}</option>
						</select>
					</FormField>
				)}
				{metric !== "server_offline" && (
					<FormField label={t(capacityMetric ? "alertRulesPage.createForm.thresholdDays" : "alertRulesPage.createForm.threshold")} htmlFor="alertThreshold">
						<NumberInput
							id="alertThreshold"
							value={threshold}
							onValueChange={setThreshold}
							min={0}
							max={thresholdMax}
							className="font-mono"
						/>
					</FormField>
				)}
			</div>

			{capacityMetric && (
				<p className="text-xs text-[var(--text-muted)]">{t("alertRulesPage.createForm.capacityHint")}</p>
			)}
			{invertedCapacityRule && (
				<Notice tone="warning" compact data-testid="capacity-operator-warning">
					{t("alertRulesPage.createForm.capacityOperatorWarning")}
				</Notice>
			)}

			<div className="grid gap-3 sm:grid-cols-2">
				<FormField
					label={t("alertRulesPage.createForm.duration")}
					htmlFor="alertDurationSeconds"
					hint={t("alertRulesPage.createForm.durationHint")}
				>
					<NumberInput
						id="alertDurationSeconds"
						value={durationSeconds}
						onValueChange={setDurationSeconds}
						min={0}
						integer
						className="font-mono"
					/>
				</FormField>
				<div className="space-y-1.5">
					<label className="ui-label">
						{t("alertRulesPage.createForm.targetNodes")}
					</label>
					<div data-tile className="flex flex-wrap gap-1.5 p-2">
						{servers.length === 0 ? (
							<span className="text-xs text-[var(--text-muted)]">
								{t("alertRulesPage.createForm.noNodes")}
							</span>
						) : (
							<>
								<Chip
									selected={selectedServerIds.length === 0}
									onClick={() => setSelectedServerIds([])}
								>
									{t("alertRulesPage.createForm.allNodes")}
								</Chip>
								{servers.map((server) => (
									<Chip
										key={server.id}
										selected={selectedServerIds.includes(server.id)}
										onClick={() => toggleServer(server.id)}
									>
										{server.name}
									</Chip>
								))}
							</>
						)}
					</div>
				</div>
			</div>

			<div data-tile className="space-y-1.5 p-3">
				<label className="ui-label">
					{t("alertRulesPage.createForm.playbooks")}
				</label>
				<p className="text-xs text-[var(--text-muted)]">
					{t("alertRulesPage.createForm.playbooksHint")}
				</p>
				<div className="mt-2 flex flex-wrap gap-1.5">
					{playbooks.length === 0 ? (
						<span className="text-xs text-[var(--text-muted)]">
							{t("alertRulesPage.createForm.noPlaybooks")}
						</span>
					) : (
						playbooks.map((playbook) => (
							<Chip
								key={playbook.id}
								selected={selectedPlaybookIds.includes(playbook.id)}
								onClick={() => togglePlaybook(playbook.id)}
								disabled={!playbook.enabled}
							>
								{playbook.name}
								{!playbook.enabled
									? ` · ${t("alertRulesPage.createForm.playbookDisabled")}`
									: ""}
							</Chip>
						))
					)}
				</div>
			</div>

			<div className="space-y-1.5">
				<label className="ui-label">
					{t("alertRulesPage.createForm.channels")}
				</label>
				<div className="flex flex-wrap gap-2">
					{channelTiles.map(({ key, i18nKey }) => (
						<CheckboxField
							key={key}
							checked={channels.includes(key)}
							// Taken off, a platform channel cannot be put back by a customer.
							disabled={grantedPlatformChannels.includes(key) && !channels.includes(key)}
							onChange={() => toggleChannel(key)}
							label={t(i18nKey)}
							variant="tile"
						/>
					))}
				</div>
				{!canUsePlatformChannels && (
					<p className="text-xs text-[var(--text-muted)]">{t("alertRulesPage.createForm.platformChannelsHint")}</p>
				)}
				{heldPlatformChannels.length > 0 && (
					<Notice tone="warning" compact data-testid="platform-channels-warning">
						{t("alertRulesPage.createForm.platformChannelsGranted", {
							channels: heldPlatformChannels.map((channel) => t(`alertRulesPage.channel.${channel}`)).join(t("common.listSeparator")),
						})}
					</Notice>
				)}
			</div>

			{channels.includes("webhook") && (
				<FormField
					label={t("alertRulesPage.createForm.webhookUrl")}
					htmlFor="alertRuleWebhookUrl"
					// The stored address is not sent to the page (it usually carries a token): an empty field on
					// a rule that has one means "keep it", and the form says so.
					hint={initialRule?.webhookConfigured ? t("alertRulesPage.createForm.webhookUrlKeepHint") : undefined}
				>
					<input
						id="alertRuleWebhookUrl"
						type="url"
						inputMode="url"
						value={webhookUrl}
						onChange={(e) => setWebhookUrl(e.target.value)}
						placeholder={initialRule?.webhookConfigured ? t("alertRulesPage.createForm.webhookUrlKeepPlaceholder") : "https://"}
						className={cn(UI_INPUT, "font-mono")}
					/>
				</FormField>
			)}

			<FormField label={t("alertRulesPage.createForm.cooldown")} htmlFor="alertRuleCooldown">
				<NumberInput
					id="alertRuleCooldown"
					value={cooldown}
					onValueChange={setCooldown}
					min={1}
					integer
					className="w-32 font-mono"
				/>
			</FormField>
			<FormField label={t("alertRulesPage.createForm.escalation")} htmlFor="alertRuleEscalation" hint={t("alertRulesPage.createForm.escalationHint")}>
				<NumberInput
					id="alertRuleEscalation"
					value={escalationMinutes}
					onValueChange={setEscalationMinutes}
					min={1}
					max={10080}
					integer
					className="w-32 font-mono"
				/>
			</FormField>

			<FormField label={t("alertRulesPage.createForm.onCall")} htmlFor="alertRuleOnCall">
				{directory && directory.length > 0 ? (
					<select
						id="alertRuleOnCall"
						multiple
						value={onCallUserIds}
						onChange={(e) => setOnCallUserIdsText(Array.from(e.target.selectedOptions, (option) => option.value).join("\n"))}
						className={`${UI_INPUT} min-h-28`}
					>
						{onCallUserIds.filter((id) => !directory.some((user) => user.id === id)).map((id) => <option key={id} value={id}>{id}</option>)}
						{directory.map((user) => <option key={user.id} value={user.id}>{user.label}</option>)}
					</select>
				) : (
					<textarea
						id="alertRuleOnCall"
						value={onCallUserIdsText}
						onChange={(e) => setOnCallUserIdsText(e.target.value)}
						placeholder={t("alertRulesPage.createForm.onCallPlaceholder")}
						rows={2}
						className={UI_INPUT}
					/>
				)}
				{directoryError && (
					<Notice
						tone="warning"
						compact
						className="mt-1.5"
						action={{
							label: t("alertRulesPage.createForm.directoryRetry"),
							onClick: () => setDirectoryAttempt((attempt) => attempt + 1),
						}}
					>
						{t("alertRulesPage.createForm.directoryFailed")}
					</Notice>
				)}
				<p className="mt-1 text-xs text-[var(--text-muted)]">{t("alertRulesPage.createForm.onCallHint")}</p>
			</FormField>


			<FormField
				label={t("alertRulesPage.createForm.silenceWindows")}
				htmlFor="alertSilenceWindows"
				hint={t("alertRulesPage.createForm.silenceWindowsHint", { zone: APP_TIME_ZONE })}
			>
				<textarea
					id="alertSilenceWindows"
					value={silenceWindowsText}
					onChange={(e) => setSilenceWindowsText(e.target.value)}
					rows={2}
					placeholder={t("alertRulesPage.createForm.silenceWindowsPlaceholder")}
					className={cn(UI_INPUT, "font-mono")}
				/>
			</FormField>

			{/* By the button that was pressed: the form is several screens long. */}
			{error && <Notice tone="danger" compact onDismiss={() => setError(null)} dismissLabel={t("common.close")}>{error}</Notice>}

			<div className="flex gap-3 pt-2">
				<ActionButton variant="primary"
					type="submit"
					disabled={submitting}>
					{initialRule
						? t(submitting ? "alertRulesPage.editForm.submitting" : "alertRulesPage.editForm.submit")
						: t(submitting ? "alertRulesPage.createForm.submitting" : "alertRulesPage.createForm.submit")}
				</ActionButton>
				<ActionButton type="button" variant="secondary" onClick={requestDiscard}>
					{t("alertRulesPage.createForm.cancel")}
				</ActionButton>
			</div>
			{discardDialog}
		</form>
	);
}
