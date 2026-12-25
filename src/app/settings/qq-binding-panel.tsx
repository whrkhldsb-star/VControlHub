"use client";

import { useEffect, useRef, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

/** Requests in a row, each just under a minute: a longer one would be cut off on its way. */
const ROUNDS = 5;

/**
 * Finds the openid QQ has for the person at the page, which is shown nowhere: they send the bot a number, and the hub
 * listens for it (POST /api/settings/qq-binding).
 */
export function QqBindingPanel({ settings, onFound }: { settings: Record<string, string>; onFound: (openId: string) => void }) {
  const { t } = useI18n();
  const [code, setCode] = useState<string | null>(null);
  const [result, setResult] = useState<{ tone: "success" | "warning" | "danger"; text: string } | null>(null);
  const waiting = useRef<AbortController | null>(null);
  useEffect(() => () => waiting.current?.abort(), []);

  const bot = { appId: (settings["qq.appId"] ?? "").trim(), appSecret: settings["qq.appSecret"] ?? "" };
  const ready = settings["qq.enabled"] === "true" && bot.appId !== "" && bot.appSecret !== "";

  const start = async () => {
    const number = String(100_000 + (crypto.getRandomValues(new Uint32Array(1))[0]! % 900_000));
    const abort = new AbortController();
    waiting.current = abort;
    setResult(null);
    setCode(number);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { openId } = await api.post<{ openId: string | null }>("/api/settings/qq-binding", { ...bot, code: number }, { signal: abort.signal });
        if (abort.signal.aborted) return;
        if (openId) {
          onFound(openId);
          setResult({ tone: "success", text: t("settingsClient.qqBinding.found") });
          return;
        }
      }
      setResult({ tone: "warning", text: t("settingsClient.qqBinding.timeout") });
    } catch (error) {
      if (!abort.signal.aborted) setResult({ tone: "danger", text: getErrorMessage(error, t("settingsClient.qqBinding.failed")) });
    } finally {
      if (waiting.current === abort) setCode(null);
    }
  };
  const cancel = () => {
    waiting.current?.abort();
    waiting.current = null;
    setCode(null);
  };

  return (
    <div className="space-y-2" data-testid="qq-binding">
      {code ? (
        <div data-inset className="space-y-2 p-3" role="status">
          <p className="text-sm text-[var(--text-secondary)]">{t("settingsClient.qqBinding.waiting")}</p>
          <p className="select-all font-mono text-2xl tracking-[0.2em] text-[var(--text-primary)]">{code}</p>
          <p className="text-xs text-[var(--text-muted)]">{t("settingsClient.qqBinding.inUse")}</p>
          <ActionButton size="sm" variant="secondary" onClick={cancel}>{t("settingsClient.qqBinding.cancel")}</ActionButton>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton size="sm" variant="secondary" disabled={!ready} onClick={() => void start()}>{t("settingsClient.qqBinding.start")}</ActionButton>
          <span className="text-xs text-[var(--text-muted)]">{t(ready ? "settingsClient.qqBinding.hint" : "settingsClient.qqBinding.needBot")}</span>
        </div>
      )}
      {result ? <Notice tone={result.tone} compact>{result.text}</Notice> : null}
    </div>
  );
}
