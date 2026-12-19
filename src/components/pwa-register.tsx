"use client"; /** * PwaRegister — registers the VControlHub service worker and exposes the * user-visible PWA state: offline banner + update prompt. */
import { useEffect, useRef, useState } from "react";
import { useToast } from "@/components/toast-provider";
import { createLogger } from "@/lib/logging";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";

const logger = createLogger("pwa-register");

type PwaUpdateState = { waiting: ServiceWorker | null; visible: boolean };
function isStandaloneDisplayMode() {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}
export function PwaRegister() {
  const { addToast } = useToast();
  const { t } = useI18n();
  const [isOffline, setIsOffline] = useState(false);
  const [isInstalled, setIsInstalled] = useState(false);
  const [updateState, setUpdateState] = useState<PwaUpdateState>({
    waiting: null,
    visible: false,
  });
  const updateRequestedRef = useRef(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const initialize = setTimeout(() => {
      setIsOffline(!navigator.onLine);
      setIsInstalled(isStandaloneDisplayMode());
    }, 0);
    const handleOnline = () => {
      setIsOffline(false);
      addToast("success", t("pwa.status.online"));
    };
    const handleOffline = () => {
      setIsOffline(true);
      addToast("warning", t("pwa.status.offline"), 6000);
    };
    const handleAppInstalled = () => {
      setIsInstalled(true);
      addToast("success", t("pwa.install.installed"));
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("appinstalled", handleAppInstalled);
    return () => {
      clearTimeout(initialize);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, [addToast, t]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!navigator.serviceWorker) {
      logger.info("service worker unsupported");
      return;
    }
    const sw = navigator.serviceWorker;
    const lifecycle = new AbortController();
    let refreshing = false;
    const handleControllerChange = () => {
      // A first-time service-worker install also emits controllerchange. Do
      // not reload in that case: it can race with login/form navigation.
      if (!updateRequestedRef.current || refreshing) return;
      refreshing = true;
      window.location.reload();
    };
    sw.addEventListener("controllerchange", handleControllerChange);
    const notifyUpdateAvailable = (worker: ServiceWorker) => {
      // Banner-only: sticky toast duplicated the same copy and stayed after
      // dismiss of the inline update banner.
      setUpdateState({ waiting: worker, visible: true });
    };
    const onUpdateFound = (registration: ServiceWorkerRegistration) => {
      // A first install can already control the page when statechange runs
      // (skipWaiting + clients.claim). Check for a predecessor up front.
      const { active, installing } = registration;
      if (!active || !installing || active === installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed") {
          notifyUpdateAvailable(installing);
        }
      }, { signal: lifecycle.signal });
    };
    sw.register("/sw.js", { scope: "/" })
      .then((registration) => {
        if (lifecycle.signal.aborted) return;
        logger.info("service worker registered", { scope: registration.scope });
        if (registration.active && registration.waiting && registration.waiting !== registration.active) {
          notifyUpdateAvailable(registration.waiting);
        }
        registration.addEventListener("updatefound", () => onUpdateFound(registration), { signal: lifecycle.signal });
      })
      .catch((err: unknown) => {
        if (lifecycle.signal.aborted) return;
        logger.error("service worker registration failed", err);
        addToast("error", t("pwa.register.failed"));
      });
    return () => {
      lifecycle.abort();
      sw.removeEventListener("controllerchange", handleControllerChange);
    };
  }, [addToast, t]);
  const refreshToUpdate = () => {
    const worker = updateState.waiting;
    // sw.js activates new versions on its own (skipWaiting + clients.claim):
    // by the time the banner is clicked the worker has usually taken over and
    // controllerchange already fired, so waiting for it never reloaded.
    const alreadyActive = !worker || worker.state === "activating" || worker.state === "activated" || worker.state === "redundant"
      || navigator.serviceWorker?.controller === worker;
    if (!alreadyActive) {
      updateRequestedRef.current = true;
      worker.postMessage({ type: "VCH_PWA_SKIP_WAITING" });
      return;
    }
    window.location.reload();
  };
  if (!isOffline && !updateState.visible && !isInstalled) return null;
  return (
    <div
      className="fixed bottom-24 left-1/2 z-[90] w-[min(calc(100vw-2rem),34rem)] -translate-x-1/2 space-y-2 md:bottom-5"
      aria-live="polite"
    >
      {isOffline && (
        <div className="rounded-2xl border border-[var(--warning-border)] bg-[var(--warning-bg)] px-4 py-3 text-sm text-[var(--warning)] shadow-[var(--shadow-lg)] backdrop-blur">
          <div className="font-medium">{t("pwa.status.offlineTitle")}</div>
          <div className="mt-1 text-xs opacity-80">
            {t("pwa.status.offlineDescription")}
          </div>
        </div>
      )}
      {updateState.visible && (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--accent-border)] bg-[var(--surface-elevated)] px-4 py-3 text-sm text-[var(--text-primary)] shadow-[var(--shadow-lg)] backdrop-blur">
          <div>
            <div className="font-medium">{t("pwa.update.available")}</div>
            <div className="mt-1 text-xs text-[var(--text-muted)]">
              {t("pwa.update.description")}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              className="rounded-lg px-2 py-1 text-xs text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              onClick={() =>
                setUpdateState((state) => ({ ...state, visible: false }))
              }
            >
              {t("pwa.update.dismiss")}
            </button>
            <ActionButton size="sm" variant="primary" 
              onClick={refreshToUpdate}>
              {t("pwa.update.refresh")}
            </ActionButton>
          </div>
        </div>
      )}
    </div>
  );
}
