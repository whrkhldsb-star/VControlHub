"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/http/api-client";
import { isAcceptableTwoFactorCodeShape } from "@/lib/auth/two-factor-challenge-shape";
import { useI18n } from "@/lib/i18n/use-locale";

import { ActionButton } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { CheckboxField, Notice } from "@/components/ui-primitives";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { UI_INPUT } from "@/lib/ui/classes";
import { copyText } from "@/lib/ui/clipboard";
import { cn } from "@/lib/ui/cn";
import { useAsyncAction } from "@/lib/hooks/use-async-action";

type RecoveryCodesResponse = { recoveryCodes?: string[] };
type Step = "idle" | "setup" | "verify" | "disable" | "regenerate" | "recovery";

/**
 * The six digits of a setup code as typed or pasted: authenticator apps show "123 456" (some "123-456"), and a
 * copied code can carry spaces. Everything but the digits goes; more than six digits keep the first six.
 */
export function normalizeSetupCode(value: string): string {
  return value.replace(/\D/g, "").slice(0, 6);
}

/**
 * What the "code or recovery code" field keeps of what was typed or pasted. An authenticator code pasted as
 * "123 456" or "123-456" is six digits: the separators go, or the code never had the shape the button waits for.
 * Anything else (a recovery code, with or without its dashes) stays as typed; the server reads its separators.
 */
export function normalizeSecondFactorInput(value: string): string {
  const compact = value.replace(/[\s-]/g, "");
  return /^\d{1,6}$/.test(compact) ? compact : value;
}

function useTwoFactorSettings(enabled: boolean, recoveryGraceUntil?: number) {
  const { t } = useI18n();
  const router = useRouter();
  const [enabledOverride, setEnabledOverride] = useState<boolean | null>(null);
  const isEnabled = enabledOverride ?? enabled;
  const [step, setStep] = useState<Step>("idle");
  const [secret, setSecret] = useState("");
  // Signed ticket from /2fa/setup. The seed shown above is for the user's
  // authenticator; this is what actually authorises the enable call, so the
  // browser cannot substitute a seed of its own choosing.
  const [enrollmentToken, setEnrollmentToken] = useState("");
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [code, setCode] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [spentGrace, setSpentGrace] = useState(false);
  const recoveryGrace = Boolean(recoveryGraceUntil) && !spentGrace;
  useEffect(() => {
    if (!recoveryGraceUntil) return;
    const timeout = setTimeout(() => { setSpentGrace(true); setCurrentPassword(""); }, Math.max(0, recoveryGraceUntil - Date.now()));
    return () => clearTimeout(timeout);
  }, [recoveryGraceUntil]);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const { run, busyKey, error, setError } = useAsyncAction();
  const loading = busyKey !== null;
  const setupCode = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = setupCode.current;
    if (!error || loading || !input) return;
    input.focus({ preventScroll: true });
    input.select();
    input.scrollIntoView?.({ block: "center" });
  }, [error, loading]);
  // The codes are shown once: whether the copy worked has to be said, or they are dismissed uncopied.
  const [copyOutcome, setCopyOutcome] = useState<"copied" | "failed" | null>(null);
  // Shown once and gone for good: they are put away only once the person says they kept them, and leaving the
  // page before that (a reload, a link, Back) asks first.
  const [codesSaved, setCodesSaved] = useState(false);
  const codesAtRisk = step === "recovery" && recoveryCodes.length > 0 && !codesSaved;
  const { discardDialog: leaveCodesDialog } = useUnsavedChangesGuard({
    dirty: codesAtRisk,
    copy: {
      title: t("auth.2fa-recovery-leave-title"),
      description: t("auth.2fa-recovery-leave-description"),
      stay: t("auth.2fa-recovery-leave-stay"),
      discard: t("auth.2fa-recovery-leave-confirm"),
    },
  });
  const showRecoveryCodes = (codes: string[]) => {
    setRecoveryCodes(codes);
    setCopyOutcome(null);
    setCodesSaved(false);
    setStep("recovery");
  };

  // Disable / regenerate accept an authenticator code OR a recovery code — a user
  // whose authenticator is gone has no other way off 2FA, and no admin can reset
  // it for them. Setup/enable stay 6-digit-only: they verify a brand-new seed.
  const secondFactorOk = recoveryGrace ? Boolean(currentPassword) : isAcceptableTwoFactorCodeShape(code);
  const factorProof = () => recoveryGrace ? { currentPassword } : { code };

  const handleSetup = async () => {
    await run("setup", async () => {
      const data = await api.post<{ secret?: string; qrDataUrl?: string; enrollmentToken?: string }>("/api/auth/2fa/setup", { currentPassword });
      if (
        typeof data.secret !== "string" ||
        typeof data.qrDataUrl !== "string" ||
        typeof data.enrollmentToken !== "string"
      ) {
        setError(t("auth.2fa-error-request-failed"));
        return;
      }
      setSecret(data.secret);
      setQrDataUrl(data.qrDataUrl);
      setEnrollmentToken(data.enrollmentToken);
      setCurrentPassword("");
      setStep("setup");
    }, { fallback: t("auth.2fa-error-request-failed") });
  };

  const handleVerify = async () => {
    if (code.length !== 6) { setError(t("auth.2fa-error-code-length")); return; }
    await run("verify", async () => {
      // One call: /2fa/enable verifies the code against the seed inside the
      // enrollment ticket. The old pre-flight PUT verified the code against a
      // caller-supplied seed, which could not prove anything.
      const enableData = await api.post<RecoveryCodesResponse>("/api/auth/2fa/enable", { code, enrollmentToken });
      if (!Array.isArray(enableData.recoveryCodes) || enableData.recoveryCodes.some((item: unknown) => typeof item !== "string")) {
        setError(t("auth.2fa-error-request-failed"));
        return;
      }
      setSecret("");
      setQrDataUrl("");
      setEnrollmentToken("");
      setCode("");
      showRecoveryCodes(enableData.recoveryCodes);
      setEnabledOverride(true);
      router.refresh();
    }, { fallback: t("auth.2fa-error-request-failed") });
  };

  const handleRegenerateRecoveryCodes = async () => {
    if (!secondFactorOk) { setError(t("auth.2fa-error-code-format")); return; }
    await run("regenerate", async () => {
      const data = await api.post<RecoveryCodesResponse>("/api/auth/2fa/recovery-codes", factorProof());
      if (!Array.isArray(data.recoveryCodes) || data.recoveryCodes.some((item: unknown) => typeof item !== "string")) {
        setError(t("auth.2fa-error-request-failed"));
        return;
      }
      setCode("");
      setCurrentPassword("");
      setSpentGrace(true);
      showRecoveryCodes(data.recoveryCodes);
    }, { fallback: t("auth.2fa-error-request-failed") });
  };

  const handleDisable = async () => {
    if (!secondFactorOk) { setError(t("auth.2fa-error-code-format")); return; }
    await run("disable", async () => {
      await api.post("/api/auth/2fa/disable", factorProof());
      setSecret("");
      setQrDataUrl("");
      setEnrollmentToken("");
      setCode("");
      setStep("idle");
      setCurrentPassword("");
      setSpentGrace(true);
      setEnabledOverride(false);
      router.refresh();
    }, { fallback: t("auth.2fa-error-request-failed") });
  };

  return {
    t, isEnabled, step, setStep, secret, setSecret, setEnrollmentToken, qrDataUrl, setQrDataUrl,
    code, setCode, currentPassword, setCurrentPassword, recoveryGrace, recoveryCodes,
    setRecoveryCodes, error, setError, loading, setupCode, copyOutcome, setCopyOutcome, codesSaved,
    setCodesSaved, leaveCodesDialog, secondFactorOk, handleSetup, handleVerify,
    handleRegenerateRecoveryCodes, handleDisable,
  };
}

function TwoFactorEnrollment({ settings }: { settings: ReturnType<typeof useTwoFactorSettings> }) {
  const {
    t, step, setStep, secret, setSecret, setEnrollmentToken, qrDataUrl, setQrDataUrl, code, setCode,
    error, setError, loading, setupCode, handleVerify,
  } = settings;
  return (
    <>
      {step === "setup" && (
        <div className="space-y-4">
          <p className="text-xs text-[var(--text-secondary)]">
            {t("auth.2fa-scan-qr-instruction")}
          </p>
          {qrDataUrl ? (
            <Image
              src={qrDataUrl}
              alt="2FA QR Code"
              className="mx-auto rounded-lg border border-[var(--border-subtle)]"
              width={200}
              height={200}
              unoptimized
            />
          ) : null}
          <div data-inset className="p-3">
            <p className="text-xs text-[var(--text-muted)] mb-1">{t("auth.2fa-secret-label")}</p>
            <code className="text-xs text-[var(--color-action-text)] break-all select-all">{secret}</code>
          </div>
          <p className="text-xs text-[var(--text-secondary)]">
            {t("auth.2fa-enter-code-instruction")}
          </p>
          <label htmlFor="two-factor-setup-code" className="ui-label block">
            {t("auth.2fa-code-label")}
          </label>
          <div className="flex gap-2">
            {/* No maxLength: the browser cut a pasted "123 456" to "123 45" before the spaces were stripped.
                The digits are kept, six at most. */}
            <input
              id="two-factor-setup-code"
              ref={setupCode}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "two-factor-setup-error" : undefined}
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              readOnly={loading}
              onChange={(e) => {
                setError(null);
                setCode(normalizeSetupCode(e.target.value));
              }}
              placeholder="000000"
              className={cn(UI_INPUT, "flex-1")}
            />
            <ActionButton size="sm" type="button" onClick={handleVerify} disabled={loading || code.length !== 6}>
              {loading ? t("auth.2fa-verifying") : t("auth.2fa-confirm-enable")}
            </ActionButton>
          </div>
          {error && <Notice id="two-factor-setup-error" tone="danger" compact>{error}</Notice>}
          <button
            type="button"
            onClick={() => { setStep("idle"); setCode(""); setError(null); setQrDataUrl(""); setSecret(""); setEnrollmentToken(""); }}
            className="text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition"
          >
            {t("auth.2fa-cancel")}
          </button>
        </div>
      )}
    </>
  );
}

export function TwoFactorSettings({ enabled, recoveryGraceUntil }: { enabled: boolean; recoveryGraceUntil?: number }) {
  const settings = useTwoFactorSettings(enabled, recoveryGraceUntil);
  const {
    t, isEnabled, step, setStep, code, setCode, currentPassword, setCurrentPassword, recoveryGrace,
    recoveryCodes, setRecoveryCodes, error, setError, loading, copyOutcome, setCopyOutcome,
    codesSaved, setCodesSaved, leaveCodesDialog, secondFactorOk, handleSetup,
    handleRegenerateRecoveryCodes, handleDisable,
  } = settings;

  return (
    <div id="2fa" data-inset className="p-5">
      <div className="flex items-center justify-between mb-4">
        <h3 className="ui-title-group">{t("auth.2fa-section-title")}</h3>
        <StatusBadge tone={isEnabled ? "success" : "neutral"} size="sm">
          {isEnabled ? t("auth.2fa-enabled") : t("auth.2fa-disabled")}
        </StatusBadge>
      </div>

      {error && step !== "setup" && (
        <Notice tone="danger" compact>{error}</Notice>
      )}
      {isEnabled && recoveryGrace && <Notice tone="warning" compact>{t("auth.2fa-recovery-grace")}</Notice>}

      {step === "idle" && !isEnabled && (
        <form onSubmit={(event) => { event.preventDefault(); void handleSetup(); }}>
          <p className="text-xs text-[var(--text-secondary)] mb-3">
            {t("auth.2fa-setup-description")}
          </p>
          <label htmlFor="two-factor-current-password" className="ui-label block">
            {t("auth.2fa-current-password-label")}
          </label>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <input
              id="two-factor-current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              className={cn(UI_INPUT, "max-w-xs")}
            />
            <ActionButton size="sm" type="submit" variant="primary" loading={loading} disabled={!currentPassword}>
              {loading ? t("auth.2fa-generating") : t("auth.2fa-enable")}
            </ActionButton>
          </div>
        </form>
      )}

      {step === "idle" && isEnabled && (
        <div>
          {!recoveryGrace && <p className="text-xs text-[var(--text-secondary)] mb-3">{t("auth.2fa-disable-description")}</p>}
          <div className="flex flex-wrap gap-2">
            <ActionButton size="sm" type="button" variant="secondary" onClick={() => { setStep("regenerate"); setCode(""); setError(null); }}>
              {t("auth.2fa-regenerate-recovery-codes")}
            </ActionButton>
            <ActionButton size="sm" type="button" variant="danger" onClick={() => { setStep("disable"); setCode(""); setError(null); }}>
              {t("auth.2fa-disable")}
            </ActionButton>
          </div>
        </div>
      )}

      <TwoFactorEnrollment settings={settings} />

      {step === "disable" && (
        <div className="space-y-4">
          {!recoveryGrace && <p className="text-xs text-[var(--text-secondary)]">{t("auth.2fa-disable-instruction")}</p>}
          <label htmlFor="two-factor-disable-code" className="ui-label block">
            {t(recoveryGrace ? "auth.2fa-current-password-label" : "auth.2fa-code-or-recovery-label")}
          </label>
          <div className="flex gap-2">
            <input
              id="two-factor-disable-code"
              type={recoveryGrace ? "password" : "text"}
              autoComplete={recoveryGrace ? "current-password" : "one-time-code"}
              maxLength={recoveryGrace ? 128 : 19}
              value={recoveryGrace ? currentPassword : code}
              onChange={(e) => (recoveryGrace ? setCurrentPassword(e.target.value) : setCode(normalizeSecondFactorInput(e.target.value)))}
              placeholder={recoveryGrace ? undefined : t("auth.2fa-code-or-recovery-placeholder")}
              className={cn(UI_INPUT, "flex-1")}
            />
            <ActionButton
              variant="danger-solid"
              onClick={handleDisable}
              loading={loading}
              disabled={!secondFactorOk}
            >
              {loading ? t("auth.2fa-verifying") : t("auth.2fa-confirm-disable")}
            </ActionButton>
          </div>
          <button
            type="button"
            onClick={() => { setStep("idle"); setCode(""); setCurrentPassword(""); setError(null); }}
            className="text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition"
          >
            {t("auth.2fa-cancel")}
          </button>
        </div>
      )}

      {step === "regenerate" && (
        <div className="space-y-4">
          {!recoveryGrace && <p className="text-xs text-[var(--text-secondary)]">{t("auth.2fa-regenerate-recovery-description")}</p>}
          <label htmlFor="two-factor-regenerate-code" className="ui-label block">
            {t(recoveryGrace ? "auth.2fa-current-password-label" : "auth.2fa-code-or-recovery-label")}
          </label>
          <div className="flex gap-2">
            <input
              id="two-factor-regenerate-code"
              type={recoveryGrace ? "password" : "text"}
              autoComplete={recoveryGrace ? "current-password" : "one-time-code"}
              maxLength={recoveryGrace ? 128 : 19}
              value={recoveryGrace ? currentPassword : code}
              onChange={(e) => (recoveryGrace ? setCurrentPassword(e.target.value) : setCode(normalizeSecondFactorInput(e.target.value)))}
              placeholder={recoveryGrace ? undefined : t("auth.2fa-code-or-recovery-placeholder")}
              className={cn(UI_INPUT, "flex-1")}
            />
            <ActionButton size="sm" type="button" onClick={handleRegenerateRecoveryCodes} disabled={loading || !secondFactorOk}>
              {loading ? t("auth.2fa-verifying") : t("auth.2fa-regenerate-recovery-codes")}
            </ActionButton>
          </div>
          <button type="button" onClick={() => { setStep("idle"); setCode(""); setCurrentPassword(""); setError(null); }} className="text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition">
            {t("auth.2fa-cancel")}
          </button>
        </div>
      )}

      {step === "recovery" && (
        <div className="space-y-4">
          <Notice tone="warning" compact>
            {t("auth.2fa-recovery-warning")}
          </Notice>
          <div>
            <p className="text-xs font-medium text-[var(--text-primary)]">{t("auth.2fa-recovery-title")}</p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">{t("auth.2fa-recovery-description")}</p>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {recoveryCodes.map((recoveryCode) => (
              <code data-inset="" key={recoveryCode} className="px-3 py-2 text-center text-sm font-semibold text-[var(--text-primary)] select-all">
                {recoveryCode}
              </code>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <ActionButton size="sm"
              type="button"
              variant="secondary"
              onClick={async () => setCopyOutcome((await copyText(recoveryCodes.join("\n"))) ? "copied" : "failed")}>
              {t("auth.2fa-recovery-copy")}
            </ActionButton>
          </div>
          {copyOutcome ? (
            <p role="status" className={cn("text-xs", copyOutcome === "copied" ? "text-[var(--success)]" : "text-[var(--danger)]")}>
              {t(copyOutcome === "copied" ? "auth.2fa-recovery-copied" : "auth.2fa-recovery-copy-failed")}
            </p>
          ) : null}
          {/* Put away only on the person's word: one click on "done" used to drop codes never copied. */}
          <CheckboxField
            label={t("auth.2fa-recovery-saved")}
            hint={t("auth.2fa-recovery-saved-hint")}
            checked={codesSaved}
            onChange={(event) => setCodesSaved(event.target.checked)}
            data-testid="two-factor-recovery-ack"
          />
          <ActionButton size="sm" type="button" disabled={!codesSaved} onClick={() => { setRecoveryCodes([]); setCopyOutcome(null); setCodesSaved(false); setStep("idle"); }}>
            {t("auth.2fa-recovery-done")}
          </ActionButton>
        </div>
      )}
      {leaveCodesDialog}
    </div>
  );
}
