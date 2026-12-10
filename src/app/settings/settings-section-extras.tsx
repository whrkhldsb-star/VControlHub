"use client";

/**
 * What some settings sections offer beside their fields:
 *   - `TurnstileProbe`   — the live Cloudflare Turnstile widget for the site key being saved; its token proves the
 *                          pair of keys before they guard the login (see verifyTurnstileProbe).
 *   - `ChannelTestPanel` — "Send test" for SMTP and Telegram with the values on the page, saved or not.
 */
import { useEffect, useRef, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

/* ── Turnstile ────────────────────────────────────────────── */

/** Cloudflare's widget script (TURNSTILE_SCRIPT_URL), rendered explicitly into the settings page. */
const TURNSTILE_EXPLICIT_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type TurnstileWidgetOptions = {
  sitekey: string;
  callback: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: (code?: string) => void;
  theme?: "auto" | "light" | "dark";
  language?: string;
};
type TurnstileApi = { render: (container: HTMLElement, options: TurnstileWidgetOptions) => string; remove: (widgetId: string) => void };

let turnstileLoader: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  const existing = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
  if (existing) return Promise.resolve(existing);
  turnstileLoader ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = TURNSTILE_EXPLICIT_SCRIPT;
    script.async = true;
    script.onload = () => {
      const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
      if (api) resolve(api);
      else reject(new Error("turnstile"));
    };
    script.onerror = () => reject(new Error("turnstile"));
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    // A failed load may be retried by the next widget (a blocked network that comes back).
    turnstileLoader = null;
    throw error;
  });
  return turnstileLoader;
}

/**
 * Whether saving the settings as they stand leaves Turnstile on with keys that have not been proven: both keys
 * set and either one changed. A secret left masked ("***") is the stored one, and still counts as set.
 */
export function turnstileProbeRequired(settings: Record<string, string>, saved: Record<string, string>): boolean {
  const site = (settings["security.turnstileSiteKey"] ?? "").trim();
  const secret = (settings["security.turnstileSecretKey"] ?? "").trim();
  const changed = site !== (saved["security.turnstileSiteKey"] ?? "").trim() || secret !== (saved["security.turnstileSecretKey"] ?? "").trim();
  return Boolean(site && secret && changed);
}

export function TurnstileProbe({ siteKey, token, onToken }: {
  siteKey: string;
  token: string | null;
  onToken: (token: string | null) => void;
}) {
  const { t, locale } = useI18n();
  const container = useRef<HTMLDivElement>(null);
  const onTokenRef = useRef(onToken);
  useEffect(() => { onTokenRef.current = onToken; }, [onToken]);
  const [failure, setFailure] = useState<string | null>(null);
  // The key as it stands once typing pauses: a widget for every keystroke would load and fail for each prefix.
  const [stableKey, setStableKey] = useState(siteKey);
  useEffect(() => {
    const timer = setTimeout(() => setStableKey(siteKey), 600);
    return () => clearTimeout(timer);
  }, [siteKey]);
  useEffect(() => {
    let widgetId: string | null = null;
    let cancelled = false;
    loadTurnstile().then((api) => {
      if (cancelled || !container.current) return;
      setFailure(null);
      widgetId = api.render(container.current, {
        sitekey: stableKey,
        theme: "auto",
        language: locale === "zh" ? "zh-cn" : "en",
        callback: (value) => onTokenRef.current(value),
        "expired-callback": () => onTokenRef.current(null),
        // A site key Cloudflare does not know, or a domain it is not issued for, fails here: before saving.
        "error-callback": (code) => { onTokenRef.current(null); setFailure(code ?? "error"); },
      });
    }).catch(() => { if (!cancelled) setFailure("script"); });
    return () => {
      cancelled = true;
      if (widgetId) (window as unknown as { turnstile?: TurnstileApi }).turnstile?.remove(widgetId);
    };
  }, [stableKey, locale]);
  return (
    <div data-inset className="space-y-2 p-3" data-testid="turnstile-probe">
      <p className="ui-label">{t("settingsClient.turnstileProbe.title")}</p>
      <p className="text-xs leading-5 text-[var(--text-muted)]">{t("settingsClient.turnstileProbe.hint")}</p>
      <div ref={container} data-sitekey={stableKey} />
      {token ? <p className="text-xs text-[var(--success)]" role="status">{t("settingsClient.turnstileProbe.passed")}</p> : null}
      {failure ? (
        <Notice tone="danger" compact>
          {t(failure === "script" ? "settingsClient.turnstileProbe.scriptFailed" : "settingsClient.turnstileProbe.widgetFailed", { code: failure })}
        </Notice>
      ) : null}
    </div>
  );
}

/* ── SMTP / Telegram test ─────────────────────────────────── */

export type ChannelTestResponse = {
  ok: boolean;
  delivered: string[];
  failed: Array<{ target: string; reason: string }>;
  error?: string;
};

/** The settings a channel test sends (the page's current values, saved or not). */
export const CHANNEL_TEST_KEYS: Record<"smtp" | "telegram", readonly string[]> = {
  smtp: ["smtp.host", "smtp.port", "smtp.user", "smtp.pass", "smtp.from", "smtp.requireTls", "smtp.alertRecipients"],
  telegram: ["telegram.botToken", "telegram.chatId"],
};

export function ChannelTestPanel({ channel, settings }: { channel: "smtp" | "telegram"; settings: Record<string, string> }) {
  const { t } = useI18n();
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ tone: "success" | "warning" | "danger"; text: string } | null>(null);
  const run = async () => {
    setTesting(true);
    setResult(null);
    try {
      const values = Object.fromEntries(CHANNEL_TEST_KEYS[channel].map((key) => [key, settings[key] ?? ""]));
      const answer = await csrfFetch<ChannelTestResponse>("/api/settings/test-channel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel, values }),
      });
      const separator = t("common.listSeparator");
      const failed = answer.failed.map((entry) => t("settingsClient.channelTest.failedTarget", { target: entry.target, reason: entry.reason })).join(separator);
      if (answer.error) setResult({ tone: "danger", text: t("settingsClient.channelTest.transportFailed", { reason: answer.error }) });
      else if (answer.ok) setResult({ tone: "success", text: t("settingsClient.channelTest.sent", { targets: answer.delivered.join(separator) }) });
      else if (answer.delivered.length > 0) setResult({ tone: "warning", text: t("settingsClient.channelTest.partial", { targets: answer.delivered.join(separator), failed }) });
      else setResult({ tone: "danger", text: t("settingsClient.channelTest.allFailed", { failed }) });
    } catch (error) {
      setResult({ tone: "danger", text: getErrorMessage(error, t("settingsClient.channelTest.requestFailed")) });
    } finally {
      setTesting(false);
    }
  };
  return (
    <div className="space-y-2" data-testid={`channel-test-${channel}`}>
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton size="sm" variant="secondary" loading={testing} onClick={() => void run()} data-component="channel-test">
          {t("settingsClient.channelTest.button")}
        </ActionButton>
        <span className="text-xs text-[var(--text-muted)]">{t(`settingsClient.channelTest.hint.${channel}`)}</span>
      </div>
      {result ? <Notice tone={result.tone} compact>{result.text}</Notice> : null}
    </div>
  );
}
