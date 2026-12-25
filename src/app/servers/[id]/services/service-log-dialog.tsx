"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Dialog } from "@/components/ui/dialog";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServiceLogDto, ServiceSystem } from "@/lib/server-services/types";
import { copyText } from "@/lib/ui/clipboard";

/** A service's newest log lines, read when the dialog opens; masked by the server like every command output. */
export function ServiceLogDialog({ serverId, name, system, askHref, onClose }: {
  serverId: string;
  name: string | null;
  system: ServiceSystem;
  /** The assistant with a question about this service; it reads the log itself. */
  askHref?: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const log = useApiResource<ServiceLogDto>({
    key: name ? `${serverId}:${name}` : null,
    fetcher: (signal) => api.get<ServiceLogDto>(`/api/servers/${encodeURIComponent(serverId)}/services/log?name=${encodeURIComponent(name ?? "")}`, { signal }),
  });
  const text = log.data?.text ?? "";
  // The journal's newest line is its last; the Windows entries come newest first.
  const box = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    if (system === "systemd" && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [system, text]);
  const copy = async () => setCopied(await copyText(text));
  return (
    <Dialog
      open={name !== null}
      onClose={() => { setCopied(false); onClose(); }}
      title={t("serverServices.log.title", { name: name ?? "" })}
      description={t(system === "windows" ? "serverServices.log.sourceWindows" : "serverServices.log.sourceSystemd")}
      size="2xl"
      footer={(
        // One row on a phone too: stacked, the four took a quarter of the screen from the log.
        <div className="flex w-full gap-2 *:flex-1 sm:w-auto sm:*:flex-none">
          <ActionButton variant="secondary" onClick={() => void copy()} disabled={!text}>{copied ? t("serverServices.log.copied") : t("serverServices.log.copy")}</ActionButton>
          <ActionButton variant="ghost" onClick={() => void log.reload()} disabled={log.loading}>{t("serverServices.refresh")}</ActionButton>
          {askHref ? <ButtonLink variant="secondary" href={askHref}>{t("serverServices.action.askAi")}</ButtonLink> : null}
          <ActionButton variant="primary" onClick={() => { setCopied(false); onClose(); }}>{t("serverServices.log.close")}</ActionButton>
        </div>
      )}
    >
      {log.loading && !log.data ? <InlineLoading label={t("serverServices.log.loading")} /> : null}
      {log.error ? <Notice tone="danger">{log.error}</Notice> : null}
      {log.data ? (
        <>
          {log.data.truncated ? <Notice tone="info" compact className="mb-2">{t("serverServices.log.truncated")}</Notice> : null}
          {text.trim()
            ? <pre ref={box} tabIndex={0} data-inset className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-xs text-[var(--text-primary)]">{text}</pre>
            : <p className="text-sm text-[var(--text-muted)]">{t("serverServices.log.empty")}</p>}
        </>
      ) : null}
    </Dialog>
  );
}
