"use client";

import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { useToast } from "@/components/toast-provider";
import { ruleWatches } from "@/lib/alert/rule-targets";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { isPlatformChannel } from "@/lib/notification/channel-names";

import type { AlertIncident } from "@/lib/alert/incident-dto";
import { channelLabel, type AlertRule } from "./alert-rule-types";

type Target = { rule: AlertRule; serverId: string; serverName: string };

/**
 * Takes an incident's server out of the rule that reported it: a machine that is meant to be busy need not be
 * reported, and the rule stays for the others. `leaveOut` is the action of one incident, offered while its rule is
 * among `rules` and watches the server; `leaveOutDialog` asks first.
 */
export function useLeaveServerOut({ rules, canUsePlatformChannels, onDone }: {
  rules: readonly AlertRule[];
  canUsePlatformChannels: boolean;
  /** The rule and its incidents have changed. */
  onDone: () => void;
}) {
  const [target, setTarget] = useState<Target | null>(null);
  // A platform's rule shown behind a customer comes with the page and is not read again: what was done here counts.
  const [done, setDone] = useState<readonly string[]>([]);
  const leaveOut = ({ ruleId, serverId, serverName }: AlertIncident) => {
    const rule = serverId ? rules.find((candidate) => candidate.id === ruleId) : undefined;
    return rule && serverId && ruleWatches(rule, serverId) && !done.includes(`${ruleId} ${serverId}`) ? () => setTarget({ rule, serverId, serverName }) : undefined;
  };
  return {
    leaveOut,
    leaveOutDialog: target
      ? <LeaveServerOutDialog target={target} canUsePlatformChannels={canUsePlatformChannels} onClose={() => setTarget(null)} onDone={() => { setDone((current) => [...current, `${target.rule.id} ${target.serverId}`]); onDone(); }} />
      : null,
  };
}

function LeaveServerOutDialog({ target: { rule, serverId, serverName: server }, canUsePlatformChannels, onClose, onDone }: {
  target: Target;
  canUsePlatformChannels: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  // With no server named a rule watches every one, so a rule for this server alone can only be paused.
  const alone = rule.serverIds.length === 1;
  const granted = canUsePlatformChannels || alone ? [] : rule.notifyChannels.filter(isPlatformChannel);

  return (
    <ConfirmDialog
      open
      title={t("alertRulesPage.leaveOut.title", { server })}
      description={<>
        {t(alone ? "alertRulesPage.leaveOut.aloneDesc" : "alertRulesPage.leaveOut.desc", { rule: rule.name })}
        {granted.length > 0 ? (
          <span className="mt-2 block text-[var(--warning)]">
            {t("alertRulesPage.leaveOut.channelsWait", { channels: granted.map((channel) => channelLabel(t, channel)).join(t("common.listSeparator")) })}
          </span>
        ) : null}
      </>}
      cancelLabel={t("common.cancel")}
      confirmLabel={t(alone ? "alertRulesPage.leaveOut.pause" : "alertRulesPage.leaveOut.confirm")}
      confirmVariant="primary"
      errorFallback={t("alertRulesPage.error.toggle")}
      onCancel={onClose}
      onConfirm={async () => {
        const { paused } = await api.patch<{ paused: boolean }>("/api/alert-rules", { id: rule.id, leaveOutServerId: serverId });
        addToast("success", t(paused ? "alertRulesPage.leaveOut.paused" : "alertRulesPage.leaveOut.done", { rule: rule.name, server }));
        onClose();
        onDone();
      }}
    />
  );
}
