"use client";

import { useState } from "react";
import { CheckboxField, FormField, Notice } from "@/components/ui-primitives";
import { NumberInput } from "@/components/ui/number-input";
import { UserDirectoryField } from "@/components/user-directory-field";
import { useI18n } from "@/lib/i18n/use-locale";
import { ALERT_CHANNELS, isPlatformChannel, PLATFORM_CHANNELS } from "@/lib/notification/channel-names";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import type { AlertRule } from "./alert-rule-types";

export function useRuleNotifications(initialRule: AlertRule | undefined, defaultEscalationMinutes: number) {
  const [cooldown, setCooldown] = useState(initialRule?.cooldownMinutes ?? 30);
  const [escalationMinutes, setEscalationMinutes] = useState(initialRule?.escalationMinutes ?? defaultEscalationMinutes);
  const [onCallUserIdsText, setOnCallUserIdsText] = useState((initialRule?.onCallUserIds ?? []).join("\n"));
  const [silenceWindowsText, setSilenceWindowsText] = useState((initialRule?.silenceWindows ?? []).join("\n"));
  const [channels, setChannels] = useState<string[]>(initialRule?.notifyChannels ?? ["in_app"]);
  const [webhookUrl, setWebhookUrl] = useState("");
  return {
    channels, setChannels, webhookUrl, setWebhookUrl, cooldown, setCooldown,
    escalationMinutes, setEscalationMinutes, onCallUserIdsText, setOnCallUserIdsText,
    silenceWindowsText, setSilenceWindowsText,
  };
}

export function RuleNotificationFields({ notifications, canUsePlatformChannels, initialRule, setDirty }: {
  notifications: ReturnType<typeof useRuleNotifications>;
  canUsePlatformChannels: boolean;
  initialRule?: AlertRule;
  setDirty: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const {
    channels, setChannels, webhookUrl, setWebhookUrl, cooldown, setCooldown,
    escalationMinutes, setEscalationMinutes, onCallUserIdsText, setOnCallUserIdsText,
    silenceWindowsText, setSilenceWindowsText,
  } = notifications;
  // Channels a customer cannot pick, but that an administrator put on this rule. The server refuses a
  // customer's save that carries them, so they can be taken off here (and not put back), and the form says so.
  const grantedPlatformChannels: readonly string[] = canUsePlatformChannels
    ? []
    : PLATFORM_CHANNELS.filter((channel) => initialRule?.notifyChannels.includes(channel));
  const heldPlatformChannels = grantedPlatformChannels.filter((channel) => channels.includes(channel));
  const channelTiles = ALERT_CHANNELS
    .filter((key) => canUsePlatformChannels || !isPlatformChannel(key) || grantedPlatformChannels.includes(key))
    .map((key) => ({ key, i18nKey: `alertRulesPage.channel.${key}` }));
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

  return (
    <>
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
            required={!initialRule?.webhookConfigured}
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
        <UserDirectoryField
          id="alertRuleOnCall"
          label={t("alertRulesPage.createForm.onCall")}
          placeholder={t("alertRulesPage.createForm.onCallPlaceholder")}
          value={onCallUserIdsText}
          onChange={setOnCallUserIdsText}
          maxSelected={50}
        />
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
    </>
  );
}
