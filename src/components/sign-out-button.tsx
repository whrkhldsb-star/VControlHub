"use client";

import { useRef, useState, useTransition } from "react";

import { api, ApiError } from "@/lib/http/api-client";

import { LocalizedText } from "./localized-text";
import { IconLogOut } from "./nav-icons";
import { useI18n } from "@/lib/i18n/use-locale";

type SignoutResult = { signedOut?: boolean; revocationPending?: boolean };

export function SignOutButton() {
  const [pending, startTransition] = useTransition();
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  // The server cleared this browser's cookies but could not confirm that the
  // session itself was revoked: a copy of the cookie may still work. Shown
  // once, before leaving; the next click goes to the sign-in page, since this
  // browser has nothing left to sign out with.
  const unconfirmed = useRef(false);

  function leave() {
    // Drop the service worker's caches too, so nothing from this session outlives it on a shared browser.
    try {
      navigator.serviceWorker?.controller?.postMessage({ type: "VCH_PWA_CLEAR_CACHES" });
    } catch {
      // No service worker (unsupported or not registered): nothing cached to clear.
    }
    // A full navigation clears in-memory authenticated UI and router caches.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/login";
  }

  function handleSignOut() {
    if (unconfirmed.current) {
      leave();
      return;
    }
    startTransition(async () => {
      setFailed(false);
      let result: SignoutResult | undefined;
      try {
        result = await api.post<SignoutResult>("/api/auth/signout", undefined, { headers: { Accept: "application/json" } });
      } catch (error) {
        result = error instanceof ApiError ? (error.body as SignoutResult) : undefined;
      }
      if (result?.revocationPending === true) {
        unconfirmed.current = true;
        setFailed(true);
        return;
      }
      if (result?.signedOut !== true) {
        setFailed(true);
        return;
      }
      leave();
    });
  }

  return (
    <>
      <button
        type="button"
        aria-label={t("auth.logout")}
        onClick={handleSignOut}
        disabled={pending}
        data-menu-item
        data-danger
      >
        <IconLogOut size={16} />
        <span><LocalizedText textKey="auth.logout" fallback="Sign out" /></span>
      </button>
      {failed && <p role="alert" className="px-3 text-sm text-[var(--danger)]">{t("auth.logoutFailed")}</p>}
    </>
  );
}
