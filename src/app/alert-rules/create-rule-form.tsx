"use client";

import { useState } from "react";

import { ActionButton } from "@/components/action-button";
import { CheckboxField, Chip, FormField, Notice } from "@/components/ui-primitives";
import { NumberInput } from "@/components/ui/number-input";
import { useUserDirectory } from "@/lib/hooks/use-user-directory";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { ALERT_CHANNELS, isPlatformChannel, PLATFORM_CHANNELS } from "@/lib/notification/channel-names";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import { isCapacityMetric, type PlaybookOption, type ServerOption, type AlertRule } from "./alert-rule-types";
import { RuleTargetsField, type RuleTargets } from "./rule-targets-field";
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

export function CreateRuleForm({
  servers,
  playbooks,
  onClose,
  initialRule,
  defaultEscalationMinutes,
  canUsePlatformChannels = true,
}: {
  servers: ServerOption[];
  playbooks: PlaybookOption[];
  onClose: () => void;
  /** The escalation window a new rule starts with (the platform setting). */
  defaultEscalationMinutes: number;
  /** Editing an existing rule: the same form, saved through PATCH so incidents keep their rule. */
  initialRule?: AlertRule;
  /**
   * A platform administrator may route a rule to mail, Telegram, WeChat and QQ. For a customer the server refuses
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
  const [targets, setTargets] = useState<RuleTargets>({ serverIds: initialRule?.serverIds ?? [], excludedServerIds: initialRule?.excludedServerIds ?? [] });
  const [selectedPlaybookIds, setSelectedPlaybookIds] = useState<string[]>(initialRule?.playbookIds ?? []);
  const [cooldown, setCooldown] = useState(initialRule?.cooldownMinutes ?? 30);
  const [escalationMinutes, setEscalationMinutes] = useState(initialRule?.escalationMinutes ?? defaultEscalationMinutes);
  const [onCallUserIdsText, setOnCallUserIdsText] = useState((initialRule?.onCallUserIds ?? []).join("\n"));
  const [silenceWindowsText, setSilenceWindowsText] = useState((initialRule?.silenceWindows ?? []).join("\n"));
  const [channels, setChannels] = useState<string[]>(initialRule?.notifyChannels ?? ["in_app"]);
  // On-call people are picked from the directory instead of pasted as ids;
  // a directory the viewer may not read keeps the text area.
  const { users: directory, failed: directoryError, retry: retryDirectory } = useUserDirectory(true);
  const onCallUserIds = onCallUserIdsText.split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean);
  const [webhookUrl, setWebhookUrl] = useState("");
  const { run, busyKey, error, setError } = useAsyncAction();
  const submitting = busyKey !== null;

  const [dirty, setDirty] = useState(false);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({
    dirty,
    onDiscard: onClose,
  });

  // Channels a customer cannot pick, but that an administrator put on this rule. The server refuses a
  // customer's save that carries them, so they can be taken off here (and not put back), and the form says so.
  const grantedPlatformChannels: readonly string[] = canUsePlatformChannels
    ? []
    : PLATFORM_CHANNELS.filter((channel) => initialRule?.notifyChannels.includes(channel));
  const heldPlatformChannels = grantedPlatformChannels.filter((channel) => channels.includes(channel));
  const channelTiles = ALERT_CHANNELS
    .filter((key) => canUsePlatformChannels || !isPlatformChannel(key) || grantedPlatformChannels.includes(key))
    .map((key) => ({ key, i18nKey: `alertRulesPage.channel.${key}` }));
  const isOfflineMetric = metric === "server_offline";
  // Offline, or a watched service that does not run: there is nothing to compare.
  const yesOrNoMetric = isOfflineMetric || metric === "service_down";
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
    if (channels.length === 0) {
      setError(t("alertRulesPage.createForm.error"));
      return;
    }
    await run("save", async () => {
      // Offline rules compare value 1/0; hidden UI defaults (gte/85) would never fire.
      const resolvedOperator = isOfflineMetric ? "eq" : operator;
      const resolvedThreshold = isOfflineMetric ? 1 : Math.min(threshold, thresholdMax);
      const payload = {
        ...(initialRule ? { id: initialRule.id } : {}),
        name,
        metric,
        operator: resolvedOperator,
        threshold: resolvedThreshold,
        durationSeconds,
        serverIds: targets.serverIds,
        excludedServerIds: targets.serverIds.length > 0 ? [] : targets.excludedServerIds,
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
      };
      if (initialRule) await api.patch("/api/alert-rules", payload);
      else await api.post("/api/alert-rules", payload);
      setDirty(false);
      onClose();
    }, { fallback: t("alertRulesPage.createForm.error") });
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
              if (next === "service_down") {
                // How many watched services are down: one is enough, and two checks in a row are the duration.
                setOperator("gte");
                setThreshold(1);
                setDurationSeconds(0);
              } else if (yesOrNoMetric || isCapacityMetric(next) !== isCapacityMetric(metric)) {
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
            <option value="service_down">{t("alertRulesPage.createForm.metric.service_down")}</option>
            <option value="capacity_cpu_days">{t("alertRulesPage.createForm.metric.capacity_cpu_days")}</option>
            <option value="capacity_mem_days">{t("alertRulesPage.createForm.metric.capacity_mem_days")}</option>
            <option value="capacity_disk_days">{t("alertRulesPage.createForm.metric.capacity_disk_days")}</option>
          </select>
        </FormField>
        {!yesOrNoMetric && (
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
              <option value="eq">{t("alertRulesPage.createForm.operator.eq")}</option>
            </select>
          </FormField>
        )}
        {!yesOrNoMetric && (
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
      {metric === "service_down" && (
        <p className="text-xs text-[var(--text-muted)]">{t("alertRulesPage.createForm.serviceHint")}</p>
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
        <RuleTargetsField servers={servers} value={targets} onChange={(next) => { setDirty(true); setTargets(next); }} />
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
                disabled={!playbook.enabled && !selectedPlaybookIds.includes(playbook.id)}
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
              onClick: retryDirectory,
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
