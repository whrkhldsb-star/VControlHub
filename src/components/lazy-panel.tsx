"use client";

import { useState, type ComponentType } from "react";
import { useI18n } from "@/lib/i18n/use-locale";

export function PanelLoading() {
  const { t } = useI18n();
  return <p role="status" className="p-3 text-sm">{t("common.loading")}</p>;
}

/** React.lazy caches a rejected loader. Resolve to a retry UI instead, keeping its parent's state intact. */
export function retryPanel<P extends object>(load: () => Promise<ComponentType<P>>) {
  return function RetryPanel(props: P) {
    const { t } = useI18n();
    const [panel, setPanel] = useState<ComponentType<P> | null>(null);
    const [busy, setBusy] = useState(false);
    if (panel) { const Panel = panel; return <Panel {...props} />; }
    if (busy) return <PanelLoading />;
    return <div role="alert" className="space-x-2 p-3 text-sm">{t("ux.loadPanelFailed")}
      <button type="button" className="underline" onClick={async () => {
        setBusy(true);
        try { const component = await load(); setPanel(() => component); }
        catch { /* Remain on the retry action; an offline visit may reconnect later. */ }
        finally { setBusy(false); }
      }}>{t("common.retry")}</button>
    </div>;
  };
}
