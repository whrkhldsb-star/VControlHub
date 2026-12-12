import { type AiCapabilities, modeCapNotice } from "./ai-automation-mode";
import { AiModeCapBanner, AiModeSwitcher } from "./ai-mode-switcher";
import { AiPinnedServers } from "./ai-pinned-servers";
import type { AiServerOption } from "./ai-types";
import type { AutomationModeController } from "./hooks/use-automation-mode";
import type { usePinnedServers } from "./hooks/use-pinned-servers";

export function AiComposerToolbar({
  activeConvId,
  automation,
  capabilities,
  servers,
  pins,
  dismissedCapNotice,
  setDismissedCapNotice,
}: {
  activeConvId: string | null;
  automation: AutomationModeController;
  capabilities: AiCapabilities;
  servers: AiServerOption[];
  pins: ReturnType<typeof usePinnedServers>;
  dismissedCapNotice: string | null;
  setDismissedCapNotice: (key: string | null) => void;
}) {
  /* ── Why Auto / Full auto is held back, under the switcher ───── */
  const capNotice = modeCapNotice({
    requested: automation.requested,
    effective: automation.effective,
    caps: capabilities,
    hostingEnabled: automation.hostingEnabled,
  });
  // Dismissed per conversation and reason: a different cap (or another conversation) shows again.
  const capNoticeKey = capNotice && activeConvId ? `${activeConvId}:${capNotice.reason}:${capNotice.mode}` : null;
  const canPin = capabilities.canReadServers && servers.length > 0;
  return (
    <>
      {capNotice && capNoticeKey !== dismissedCapNotice ? (
        <AiModeCapBanner
          notice={capNotice}
          isPlatformAdmin={capabilities.isPlatformAdmin}
          onDismiss={() => setDismissedCapNotice(capNoticeKey)}
        />
      ) : null}
      <AiModeSwitcher
        inline
        capabilities={capabilities}
        requested={automation.requested}
        effective={automation.effective}
        hostingEnabled={automation.hostingEnabled}
        busy={automation.busy}
        onRequestMode={automation.requestMode}
      />
      {canPin || pins.pinnedIds.length > 0 ? (
        <AiPinnedServers
          servers={servers}
          pinnedIds={pins.pinnedIds}
          canEdit={canPin}
          saving={pins.saving}
          onChange={(ids) => void pins.setPinned(ids)}
        />
      ) : null}
    </>
  );
}
