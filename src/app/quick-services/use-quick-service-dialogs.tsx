"use client";

import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useI18n } from "@/lib/i18n/use-locale";
import { InstallDialog } from "./install-dialog";
import { PendingUninstallDialogLazy, ConfigPreviewDialogLazy } from "./quick-services-dialogs-lazy";
import { type AppSource, type CatalogItem } from "./quick-services-shared";
import type { useQuickServiceCatalog } from "./use-quick-service-catalog";
import type { ConfigPreview, UseQuickServiceActionsResult } from "./quick-service-action-types";

type DialogOptions = Pick<ReturnType<typeof useQuickServiceCatalog>, "selectedServerId" | "servers" | "fetchCatalog" | "dockerStatus"> & {
  actions: UseQuickServiceActionsResult;
  patch: (filters: { tab: string; category: string; q: string }) => void;
};

export function useQuickServiceDialogs({ selectedServerId, servers, fetchCatalog, dockerStatus, actions, patch }: DialogOptions) {
  const { t } = useI18n();
  const [installedOn, setInstalledOn] = useState<string | null>(null);
  const [installDialog, setInstallDialog] = useState<CatalogItem | null>(null);
  const [configPreview, setConfigPreview] = useState<ConfigPreview<CatalogItem> | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<{ slug: string; name: string; deleteVolumes: boolean } | null>(null);
  const [pendingSourceDelete, setPendingSourceDelete] = useState<{ id: string; displayName: string } | null>(null);
  const targetEpoch = useRef(0);
  useEffect(() => {
    // Ignore a late install result after switching targets, even if this target is selected again.
    ++targetEpoch.current;
  }, [selectedServerId]);
  const [dialogServerId, setDialogServerId] = useState(selectedServerId);
  if (dialogServerId !== selectedServerId) {
    setDialogServerId(selectedServerId);
    setInstalledOn(null);
    setInstallDialog(null);
    setConfigPreview(null);
    setPendingUninstall(null);
  }
  const selectedTargetLabel = selectedServerId
    ? (servers.find((server) => server.id === selectedServerId)?.name ?? t("qsPage.targetNodeRemote"))
    : t("qsPage.targetHubHost");

  const openInstallDialog = (item: CatalogItem) => {
    if (dockerStatus && !dockerStatus.available) {
      actions.showMessage({
        type:"err",
        text: dockerStatus.installHint
          ? t("qsPage.dockerMessage", { message: dockerStatus.message ?? "", hint: dockerStatus.installHint })
          : (dockerStatus.message ?? t("qsPage.dockerUnavailable")),
      });
      return;
    }
    setInstallDialog(item);
  };

  const closeInstallDialog = () => {
    setInstallDialog(null);
  };

  const advanceInstall = (port: number) => {
    if (installDialog) setConfigPreview({ action:"install", item: installDialog, port, targetLabel: selectedTargetLabel });
  };

  const requestUpdate = (item: CatalogItem) => {
    setConfigPreview({ action:"update", item, port: item.port ?? item.defaultPort, targetLabel: selectedTargetLabel });
  };

  const confirmConfigPreview = () => {
    if (!configPreview) return;
    if (configPreview.action ==="install") {
      // Mirror the original doInstall side effects: clear the dialog
      // and the preview state, then run the network call through
      // the hook so actionSlug / message state stay coherent.
      const preview = configPreview;
      setConfigPreview(null);
      closeInstallDialog();
      const epoch = targetEpoch.current;
      void actions.doInstall(preview).then(async ok => {
        if (!ok || epoch !== targetEpoch.current) return;
        if (ok === "reviewChanged") {
          const refreshed = await fetchCatalog();
          if (epoch !== targetEpoch.current) return;
          const item = refreshed?.find(candidate => candidate.slug === preview.item.slug);
          if (item) setConfigPreview({ ...preview, item, reviewChanged: true });
          else if (refreshed) actions.showMessage({ type: "err", text: t("qsPage.installConfigMissing") });
          return;
        }
        setInstalledOn(selectedServerId);
        // The queued install is followed on the Installed tab, where its card waits for the worker.
        patch({ tab: "installed", category: "all", q: "" });
      });
      return;
    }
    const target = configPreview.item;
    setConfigPreview(null);
    actions.doAction(target.slug, "update", target.name);
  };

  const requestUninstall = (item: CatalogItem) => {
    setPendingUninstall({ slug: item.slug, name: item.name, deleteVolumes: false });
  };

  /** An installed app shown in the recommended rail: open it where it is managed. */
  const manageInstalled = (item: CatalogItem) => {
    patch({ tab: "installed", category: "all", q: item.name });
  };

  const doUninstall = async () => {
    if (!pendingUninstall) return;
    const target = pendingUninstall;
    setPendingUninstall(null);
    await actions.doUninstall(target);
  };

  const requestDeleteSource = (source: AppSource) => {
    setPendingSourceDelete({ id: source.id, displayName: source.displayName });
  };

  const doDeleteSource = async () => {
    if (!pendingSourceDelete) return;
    const id = pendingSourceDelete.id;
    setPendingSourceDelete(null);
    await actions.doDeleteSource(id);
  };
  const dialogs = (
    <>
      {/* Install Dialog (port picker) — extracted to <InstallDialog /> */}
      <InstallDialog
        open={installDialog}
        targetLabel={selectedTargetLabel}
        serverId={selectedServerId || undefined}
        onClose={closeInstallDialog}
        onAdvance={advanceInstall}
      />

      {/* Lazy: while its code loads each covers the page, so it is mounted only when it is asked for. */}
      {configPreview ? (
        <ConfigPreviewDialogLazy
          configPreview={configPreview}
          onCancel={() => setConfigPreview(null)}
          onConfirm={confirmConfigPreview}
        />
      ) : null}

      {pendingUninstall ? (
        <PendingUninstallDialogLazy
          pending={pendingUninstall}
          supportsDataDeletion={!selectedServerId}
          onCancel={() => setPendingUninstall(null)}
          onConfirm={doUninstall}
          onToggleDeleteVolumes={(next) =>
            setPendingUninstall((current) => (current ? { ...current, deleteVolumes: next } : current))
          }
        />
      ) : null}

      {/* Source-delete confirmation — shared ConfirmDialog (was a hand-rolled clone) */}
      <ConfirmDialog
        open={pendingSourceDelete !== null}
        title={t("qsPage.deleteSourceTitle")}
        description={pendingSourceDelete ? t("qsPage.deleteSourceBody", { name: pendingSourceDelete.displayName }) : undefined}
        cancelLabel={t("qsPage.cancel")}
        confirmLabel={t("qsPage.confirmDelete")}
        onCancel={() => setPendingSourceDelete(null)}
        onConfirm={doDeleteSource}
        ariaLabel={t("qsPage.deleteSourceAria")}
      />
    </>
  );

  return {
    dialogs, installedOn, setInstalledOn, selectedTargetLabel, openInstallDialog,
    requestUpdate, requestUninstall, requestDeleteSource, manageInstalled,
  };
}
