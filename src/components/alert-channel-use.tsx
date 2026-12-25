"use client";

import { useState } from "react";
import { useToast } from "@/components/toast-provider";
import { Notice } from "@/components/ui-primitives";
import type { ChannelUse } from "@/lib/alert/rule-channels";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { PlatformChannel } from "@/lib/notification/channel-names";

/**
 * Whether the alert rules that tell the reader send to a channel that is set up, and one press that makes them. A rule takes its
 * channels when it is written, so one set up later is in none of them until somebody adds it.
 *
 * Settings show it under the channel (`channel`), also when every rule sends there; the rules page shows only channels
 * no rule sends to (`onlyUnused`): a rule left out on purpose is nobody's mistake.
 */
export function AlertChannelUse({ channel, onlyUnused = false, refreshKey = "", onChanged }: {
  channel?: PlatformChannel;
  onlyUnused?: boolean;
  /** What was last saved: asked again when it changes. */
  refreshKey?: string;
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const use = useApiResource<{ channels: ChannelUse[] }>({
    key: `channel-use:${refreshKey}`,
    fetcher: (signal) => api.get<{ channels: ChannelUse[] }>("/api/alert-rules/channels", { signal }),
    keepPreviousData: true,
  });
  const [busy, setBusy] = useState<PlatformChannel | null>(null);
  const name = (item: ChannelUse) => t(`alertRulesPage.channel.${item.channel}`);

  const addToAll = async (item: ChannelUse) => {
    setBusy(item.channel);
    try {
      const { changed } = await api.post<{ changed: number }>("/api/alert-rules/channels", { channel: item.channel });
      addToast("success", t("alertChannelUse.added", { count: changed, channel: name(item) }), { action: { label: t("alertChannelUse.open"), href: "/alert-rules" } });
      await use.reload();
      onChanged?.();
    } catch (failure) {
      addToast("error", getErrorMessage(failure, t("alertChannelUse.failed")));
    } finally {
      setBusy(null);
    }
  };

  const shown = (use.data?.channels ?? []).filter((item) => item.rules > 0 && (channel ? item.channel === channel : true) && (!onlyUnused || item.using === 0));
  return shown.map((item) => (item.using === item.rules ? (
    <p key={item.channel} className="text-xs leading-5 text-[var(--text-muted)]">{t("alertChannelUse.all", { count: item.rules, channel: name(item) })}</p>
  ) : (
    <Notice key={item.channel} compact tone={item.using === 0 ? "warning" : "info"}
      action={{ label: t("alertChannelUse.addToAll", { channel: name(item) }), onClick: () => void addToAll(item), disabled: busy !== null }}>
      {item.using === 0 ? t("alertChannelUse.none", { channel: name(item) }) : t("alertChannelUse.some", { using: item.using, count: item.rules, channel: name(item) })}
    </Notice>
  )));
}
