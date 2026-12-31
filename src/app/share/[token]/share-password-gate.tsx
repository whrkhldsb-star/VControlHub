"use client";

import { useState } from "react";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

interface SharePasswordGateProps {
  token: string;
  label: string;
  placeholder: string;
  submitLabel: string;
  /** Translated fallback for a failure without a reason (from the server page). */
  failedLabel: string;
  /** Translated sentence for a request that got no answer; `failedLabel` when the page gives none. */
  networkLabel?: string;
  /** Translated "…({status})" template — "{status}" is replaced client-side. */
  failedStatusTemplate: string;
  /** DIRECTORY shares need archive=1 (or a child path) after password auth. */
  entryType?: string;
  resumePlayback?: boolean;
}

/**
 * Public share download gate.
 *
 * Password is posted in a same-origin JSON request and exchanged for a short-
 * lived HttpOnly cookie. The actual download then uses a normal browser GET,
 * preserving streaming and the native download manager for large files.
 *
 * This is a public page rendered for anonymous visitors in any locale: every
 * user-visible fallback string arrives translated from the server page (which
 * owns t() + locale) — no English fallbacks live here.
 */
export function SharePasswordGate({ token, label, placeholder, submitLabel, failedLabel, networkLabel, failedStatusTemplate, entryType, resumePlayback }: SharePasswordGateProps) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!pw || busy) return;
    setBusy(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (entryType === "DIRECTORY") params.set("archive", "1");
      const qs = params.toString();
      const url = `/api/share/${encodeURIComponent(token)}${qs ? `?${qs}` : ""}`;
      const res = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pw }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
        setError(body.message || body.error || failedStatusTemplate.replace("{status}", String(res.status)));
        return;
      }
      if (resumePlayback) window.location.reload();
      else window.location.assign(entryType === "DIRECTORY" ? `/share/${encodeURIComponent(token)}` : url);
    } catch (err) {
      // No answer at all: fetch throws a TypeError whose message is the browser's own English ("Failed to
      // fetch", "Load failed"), which is not for a visitor to read.
      setError(err instanceof TypeError ? networkLabel ?? failedLabel : getErrorMessage(err, failedLabel));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-3" onSubmit={handleSubmit}>
      <label className="ui-label block" htmlFor="share-access-password">
        {label}
      </label>
      <div className="flex gap-2">
        <input
          id="share-access-password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          placeholder={placeholder}
          className={cn(UI_INPUT, "flex-1 text-sm")}
        />
        <ActionButton variant="primary"
          type="submit"
          disabled={!pw || busy} className="shrink-0"
        >
          {submitLabel}
        </ActionButton>
      </div>
      {error ? (
        <p className="text-xs text-[var(--danger)]" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
