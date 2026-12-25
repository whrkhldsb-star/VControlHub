"use client";

import { ActionButton } from "@/components/action-button";
import { FormField, Notice, Spinner } from "@/components/ui-primitives";
import { Dialog } from "@/components/ui/dialog";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
/**
 * `InstallDialog` — port-picker modal shown when the user clicks
 * "一键安装" on a Quick Service card. Lets the user override the
 * default port, runs a debounced port-availability probe, and shows
 * the resolved image / container-port / env / volume plan before the
 * final confirmation dialog.
 *
 * Owns its own
 * `customPort` and availability check so the parent only
 * passes the open/close + "ready to advance" hooks. NOT lazy-loaded —
 * the install flow is the first thing a new admin hits, so the chunk
 * has to be available as soon as they click the tile.
 */

import { useRef, useState } from "react";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { getEnvCount, getPrimaryContainerPort, getVolumeMounts, type InstallableItem } from "./quick-services-shared";

type InstallDialogProps = {
  open: InstallableItem | null;
  targetLabel: string;
  serverId?: string;
  onClose: () => void;
  onAdvance: (port: number) => void;
};

/** A port as typed: a whole number in range, or null. `Number("80.5")` and `Number("1e3")` are numbers too. */
function parsePort(value: string): number | null {
  if (!/^\d{1,5}$/.test(value.trim())) return null;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

export function InstallDialog({ open, ...props }: InstallDialogProps) {
  if (!open) return null;
  return <InstallPort key={JSON.stringify([open.slug, props.serverId])} open={open} {...props} />;
}

function InstallPort({
  open, targetLabel, serverId, onClose, onAdvance,
}: InstallDialogProps & { open: InstallableItem }) {
  const { t } = useI18n();
  const [customPort, setCustomPort] = useState(() => String(open.defaultPort));
  const [allocationError, setAllocationError] = useState<string | null>(null);
  const allocateGen = useRef(0);
  const port = parsePort(customPort);
  const check = useApiResource({
    key: port === null ? null : customPort,
    debounceMs: 400,
    fetcher: (signal) => api.get<{ available: boolean; usedBy?: string | null }>(
      `/api/quick-services/check-port?port=${port}${serverId ? `&serverId=${encodeURIComponent(serverId)}` : ""}`, { signal },
    ),
    errorFallback: t("qsPage.checkFailed"),
  });
  const failed = allocationError ?? check.error;
  const portCheck = port === null ? null : {
    checking: check.loading && !allocationError,
    failed,
    available: !failed && !check.loading && check.data?.available,
    usedBy: !failed && !check.loading ? check.data?.usedBy : null,
  };

  function handlePortInput(value: string) {
    ++allocateGen.current;
    setAllocationError(null);
    setCustomPort(value);
    if (value === customPort && port !== null) void check.reload();
  }

  const containerPort = getPrimaryContainerPort(open);
  const envCount = getEnvCount(open);
  const volumeCount = getVolumeMounts(open).length;
  // Require a successful availability check (not merely "not known busy") before Confirm.
  const advanceDisabled = !portCheck?.available;

  const handleAdvance = () => {
    if (port === null) return;
    if (advanceDisabled) return;
    onAdvance(port);
  };

  const handleAutoAllocate = async () => {
    const gen = ++allocateGen.current;
    try {
      const data = await api.get<{ port?: number }>(
        `/api/quick-services/check-port?action=allocate&preferred=${open.defaultPort}${serverId ? `&serverId=${encodeURIComponent(serverId)}` : ""}`,
      );
      if (gen !== allocateGen.current) return;
      if (data.port) {
        handlePortInput(String(data.port));
      }
    } catch (err) {
      if (gen !== allocateGen.current) return;
      // The port can still be typed, but the button must not look dead.
      setAllocationError(getErrorMessage(err, t("qsPage.checkFailed")));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t("qsPage.installTitle", { name: open.name })}
      description={t("qsPage.installSubtitle")}
      footer={<>
        <ActionButton type="button" variant="secondary" onClick={onClose}>
          {t("qsPage.cancel")}
        </ActionButton>
        <ActionButton type="button" onClick={handleAdvance} disabled={advanceDisabled}>
          {t("qsPage.confirmInstall")}
        </ActionButton>
      </>}
    >
      <div className="space-y-4">
        <Notice tone="info" compact>
          <span className="font-semibold text-[var(--text-primary)]">{t("qsPage.targetNode")}</span>{t("common.colon")}{targetLabel}
        </Notice>

        <FormField
          label={t("qsPage.portNumberLabel")}
          htmlFor="quick-service-install-port"
          hint={t("qsPage.recommendedPort", { port: open.defaultPort })}
          actions={
            <ActionButton size="xs" variant="ghost" onClick={handleAutoAllocate}>
              {t("qsPage.autoAssign")}
            </ActionButton>
          }
        >
          <div className="relative">
            <input
              id="quick-service-install-port"
              type="number"
              min={1}
              max={65535}
              value={customPort}
              onChange={(e) => handlePortInput(e.target.value)}
              data-input
              data-error={portCheck && !portCheck.checking && !portCheck.available && !portCheck.failed ? "true" : undefined}
              className={cn(UI_INPUT, "pr-20 font-mono")}
              placeholder="1-65535"
            />
            {portCheck?.checking && (
              <div className="absolute right-3 top-1/2 -translate-y-1/2">
                <Spinner size="sm" label={t("common.loading")} />
              </div>
            )}
            {portCheck && !portCheck.checking && (
              <div
                className={cn(
                  "absolute right-3 top-1/2 -translate-y-1/2 text-xs font-medium",
                  portCheck.available ? "text-[var(--success)]" : portCheck.failed ? "text-[var(--warning)]" : "text-[var(--danger)]",
                )}
              >
                {portCheck.available ? t("qsPage.portAvailable") : portCheck.failed ? t("qsPage.checkFailed") : t("qsPage.portInUse")}
              </div>
            )}
          </div>
        </FormField>

        {portCheck && !portCheck.available && portCheck.usedBy && (
          <Notice tone="danger" compact>{t("qsPage.portInUseDetail", { usedBy: portCheck.usedBy })}</Notice>
        )}
        {portCheck?.failed && port !== null ? (
          <Notice tone="warning" compact action={{ label: t("qsPage.recheckPort"), onClick: () => { setAllocationError(null); void check.reload(); } }}>
            {t("qsPage.portCheckFailedDetail", { reason: portCheck.failed })}
          </Notice>
        ) : null}

        <div data-inset className="p-3 text-xs text-[var(--text-secondary)]">
          <div className="ui-title-caption">{t("qsPage.configPreviewTitle")}</div>
          <div className="mt-2 grid gap-1.5 text-[var(--text-primary)]">
            <span>{t("qsPage.imageLabel", { image: open.image ?? t("qsPage.imagePending") })}</span>
            <span>
              {t("qsPage.containerPortLabel", { container: containerPort ?? t("qsPage.containerPortDash"), host: customPort || String(open.defaultPort) })}
            </span>
            <span>{t("qsPage.envVarsLabel", { count: envCount })}</span>
            <span>{t("qsPage.volumesLabel", { count: volumeCount })}</span>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
