"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { QuickServiceInstallNotice } from "@/lib/quick-service/install-notice";
import { copyText } from "@/lib/ui/clipboard";
import { replaceBrowserUrl } from "@/lib/browser-history";

/** The details leave the screen after this long; they can be shown again until confirmed or expired. */
const AUTO_HIDE_MS = 5 * 60_000;

type Reveal = { token: string; slug: string; serverId: string | null };
type RevealResponse = { notice: QuickServiceInstallNotice; expiresAt?: string };

/** "23 h 59 min" style remainder; null once the deadline has passed. */
export function remainingParts(expiresAt: string | null, now: number): { hours: number; minutes: number } | null {
  if (!expiresAt) return null;
  const left = Date.parse(expiresAt) - now;
  if (!Number.isFinite(left) || left <= 0) return null;
  const minutes = Math.max(1, Math.ceil(left / 60_000));
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}

/**
 * Initial sign-in details of an installed quick service.
 *
 * They can be opened again and again until the operator confirms having saved
 * them (or 24 hours pass): a failed request, a closed tab or a missed copy no
 * longer costs a generated password. The link's token is taken out of the
 * address bar as soon as the page has it, so it stays out of history and
 * screenshots; the notification keeps the link.
 */
export function InstallReveal({ token, slug, serverId, activeServerId = serverId }: {
  token: string | null; slug: string | null; serverId: string | null; activeServerId?: string | null;
}) {
  // A client-side target change can leave the original server props in place after URL scrubbing.
  const link = token && slug ? JSON.stringify([token, slug, serverId]) : null;
  const [{ captured, reveal }, setBinding] = useState<{ captured: string | null; reveal: Reveal | null }>({ captured: null, reveal: null });
  if (token && slug && link !== captured && serverId === activeServerId) {
    setBinding({ captured: link, reveal: { token, slug, serverId } });
  } else if (reveal && (reveal.serverId !== activeServerId || serverId !== reveal.serverId)) {
    setBinding({ captured: link === captured ? captured : null, reveal: null });
  } else if (!link && captured) {
    setBinding({ captured: null, reveal });
  }

  useEffect(() => {
    if (!token) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("reveal") !== token) return;
    url.searchParams.delete("reveal");
    url.searchParams.delete("service");
    replaceBrowserUrl(`${url.pathname}${url.search}${url.hash}`);
  }, [token, slug, serverId]);

  return reveal && <RevealPanel key={JSON.stringify(reveal)} reveal={reveal} />;
}

function RevealPanel({ reveal }: { reveal: Reveal }) {
  const { t } = useI18n();
  const request = useRef<AbortController | null>(null);
  const [displayed, setDisplayed] = useState<(RevealResponse & { binding: Reveal }) | null>(null);
  const notice = displayed?.notice;
  const [state, setState] = useState<"idle" | "loading" | "acknowledging" | "acknowledged">("idle");
  const [error, setError] = useState<string | null>(null);
  const [confirmSaved, setConfirmSaved] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => () => request.current?.abort(), []);

  const hide = useCallback(() => {
    setDisplayed(null);
    setConfirmSaved(false);
    setCopied(null);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(hide, AUTO_HIDE_MS);
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    window.addEventListener("pagehide", hide);
    return () => { clearTimeout(timer); clearInterval(tick); window.removeEventListener("pagehide", hide); };
  }, [hide, notice]);

  const show = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setState("loading");
    setError(null);
    try {
      const result = await api.patch<RevealResponse>(`/api/quick-services/${encodeURIComponent(reveal.slug)}`, {
        action: "reveal",
        ref: reveal.token,
        serverId: reveal.serverId,
      }, { cache: "no-store", signal: controller.signal });
      if (controller.signal.aborted) return;
      setDisplayed({ ...result, binding: reveal });
      setNow(Date.now());
    } catch (err) {
      if (controller.signal.aborted) return;
      // The server's own reason (expired, already confirmed, no access, network): nothing is used up, so retry is offered.
      setError(getErrorMessage(err, t("qsPage.reveal.loadFailed")));
    } finally {
      if (!controller.signal.aborted) setState("idle");
    }
  }, [reveal, t]);

  const acknowledge = useCallback(async () => {
    if (!displayed || !confirmSaved || state !== "idle") return;
    const { binding } = displayed;
    setState("acknowledging");
    setError(null);
    try {
      await api.patch(`/api/quick-services/${encodeURIComponent(binding.slug)}`, {
        action: "reveal_ack",
        ref: binding.token,
        serverId: binding.serverId,
      }, { cache: "no-store" });
      hide();
      setState("acknowledged");
    } catch (err) {
      setError(getErrorMessage(err, t("qsPage.reveal.ackFailed")));
      setState("idle");
    }
  }, [displayed, confirmSaved, state, hide, t]);

  async function copy(id: string, value: string) {
    const ok = await copyText(value);
    setCopied(ok ? id : null);
    if (!ok) setError(t("qsPage.reveal.copyFailed"));
  }

  const left = remainingParts(displayed?.expiresAt ?? null, now);
  return <section data-card className="space-y-3 p-4" aria-label={t("qsPage.reveal.title")} data-testid="install-reveal">
    <h2 className="ui-title-group">{t("qsPage.reveal.title")}</h2>
    {state === "acknowledged" ? <Notice tone="success" compact>{t("qsPage.reveal.acknowledged")}</Notice> : notice ? <>
      <Notice tone="warning" compact>
        {left ? t("qsPage.reveal.expiresIn", { hours: left.hours, minutes: left.minutes }) : t("qsPage.reveal.expiresSoon")}
        {" "}{t("qsPage.reveal.keepHint")}
      </Notice>
      {notice.accessUrl ? <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-[var(--text-muted)]">{t("qsPage.reveal.accessUrl")}</span>
        <a href={notice.accessUrl} target="_blank" rel="noopener noreferrer" className="break-all font-medium text-[var(--accent)] underline underline-offset-2">{notice.accessUrl}</a>
        <ActionButton size="xs" variant="ghost" onClick={() => void copy("url", notice.accessUrl!)}>{t(copied === "url" ? "qsPage.reveal.copied" : "qsPage.reveal.copy")}</ActionButton>
      </div> : null}
      {notice.credentials.length > 0 ? <dl className="grid gap-2">
        {notice.credentials.map(({ label, value }, index) => <div key={`${label}-${index}`} className="flex flex-wrap items-center gap-2 text-sm">
          <dt className="min-w-28 text-[var(--text-muted)]">{label}</dt>
          <dd className="flex min-w-0 flex-1 items-center gap-2">
            <code data-inset="" className="min-w-0 flex-1 break-all px-2 py-1">{value}</code>
            <ActionButton size="xs" variant="ghost" aria-label={t("qsPage.reveal.copyField", { label })} onClick={() => void copy(`cred-${index}`, value)}>
              {t(copied === `cred-${index}` ? "qsPage.reveal.copied" : "qsPage.reveal.copy")}
            </ActionButton>
          </dd>
        </div>)}
      </dl> : null}
      {notice.notes.map(note => <p key={note} className="text-xs leading-5 text-[var(--text-secondary)]">{note}</p>)}
      <div className="flex flex-wrap gap-2">
        <ActionButton variant="primary" onClick={() => setConfirmSaved(true)}>{t("qsPage.reveal.saved")}</ActionButton>
        <ActionButton variant="secondary" onClick={hide}>{t("qsPage.reveal.hide")}</ActionButton>
      </div>
    </> : <>
      <p className="text-xs leading-5 text-[var(--text-secondary)]">{t("qsPage.reveal.intro")}</p>
      <ActionButton loading={state === "loading"} onClick={() => void show()}>{t(error ? "common.retry" : "qsPage.reveal.show")}</ActionButton>
    </>}
    {error ? <Notice tone="danger" compact>{error}</Notice> : null}
    <ConfirmDialog
      open={confirmSaved}
      title={t("qsPage.reveal.savedConfirmTitle")}
      description={t("qsPage.reveal.savedConfirmDesc")}
      cancelLabel={t("common.cancel")}
      confirmLabel={t("qsPage.reveal.savedConfirmButton")}
      busy={state === "acknowledging"}
      error={confirmSaved ? error : null}
      closeOnBackdrop={false}
      onCancel={() => { if (state !== "acknowledging") setConfirmSaved(false); }}
      onConfirm={acknowledge}
    />
  </section>;
}
