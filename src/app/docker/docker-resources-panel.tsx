"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useI18n } from "@/lib/i18n/use-locale";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ActionButton } from "@/components/action-button";
import { Plus, RefreshCw } from "@/components/icons";
import { Card, CountBadge } from "@/components/page-shell";
import { Dialog } from "@/components/ui/dialog";
import { FormField, Notice } from "@/components/ui-primitives";
import { cn } from "@/lib/ui/cn";
import { UI_INPUT } from "@/lib/ui/classes";
import { getErrorMessage } from "@/lib/http/error-message";
import { clearIfUnchanged } from "@/lib/ui/form-draft";

/** Networks every Docker engine creates; the engine refuses to remove them. */
const PREDEFINED_NETWORKS = new Set(["bridge", "host", "none"]);
type ResourceType = "networks" | "volumes";
type DockerNetwork = {
  Id?: string;
  Name: string;
  Driver?: string;
  Scope?: string;
};
type DockerVolume = {
  Name: string;
  Driver?: string;
  Mountpoint?: string;
  Scope?: string;
};
type ResourceResponse<T = unknown> = { data?: T; error?: string; ok?: boolean; message?: string };
type DetailState = { title: string; json: string } | null;
type PendingDelete = { serverId?: string; type: ResourceType; name: string } | null;
function resourceName(item: DockerNetwork | DockerVolume) {
  return "Name" in item ? item.Name : "";
}
function resourceMeta(item: DockerNetwork | DockerVolume) {
  const parts = [item.Driver, "Scope" in item ? item.Scope : undefined].filter(
    Boolean,
  );
  return parts.join(" · ") || "local";
}
type HostProps = { canManage?: boolean; serverId?: string; serverLabel?: string };

export function DockerResourcesPanel(props: HostProps) {
  return <HostResources key={props.serverId || ""} {...props} />;
}

function useHostResources(serverId?: string) {
  const { t } = useI18n();
  const [activeType, setActiveType] = useState<ResourceType>("networks");
  const [name, setName] = useState("");
  const [driver, setDriver] = useState("");
  const defaultDriver = activeType === "networks" ? "bridge" : "local";
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<DetailState>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete>(null);
  /** Shown in the confirmation dialog: the card's own notice is behind it. */
  const [deleteError, setDeleteError] = useState("");

  const currentServerIdRef = useRef<string | null | undefined>(serverId);
  useEffect(() => {
    currentServerIdRef.current = serverId;
    return () => { currentServerIdRef.current = null; };
  }, [serverId]);
  const resourceKind = useCallback(
    (type: ResourceType) =>
      t(
        type === "networks"
          ? "dockerResources.kind.network"
          : "dockerResources.kind.volume",
      ),
    [t],
  );
  const { data: resources, error: resourceError, loading, reload: reloadResources } = useApiResource({
    key: serverId ?? "",
    fetcher: async (signal) => {
      const scope = serverId ? `&serverId=${serverId}` : "";
      const [networkData, volumeData] = await Promise.all([
        api.get<ResourceResponse<DockerNetwork[]>>(`/api/docker/resources?type=networks${scope}`, { signal }),
        api.get<ResourceResponse<{ Volumes?: DockerVolume[] } | DockerVolume[]>>(`/api/docker/resources?type=volumes${scope}`, { signal }),
      ]);
      if (networkData.error) throw new Error(networkData.error);
      if (volumeData.error) throw new Error(volumeData.error);
      const volumePayload = volumeData.data;
      return {
        networks: Array.isArray(networkData.data) ? networkData.data : [],
        volumes: Array.isArray(volumePayload) ? volumePayload : (volumePayload?.Volumes ?? []),
      };
    },
    keepPreviousData: true,
    errorFallback: t("dockerResources.error.load"),
  });
  const networks = resources?.networks ?? [];
  const volumes = resources?.volumes ?? [];
  // A new read starts clean: the reason a previous action failed is no longer the state shown.
  const fetchResources = useCallback(() => {
    setError("");
    return reloadResources();
  }, [reloadResources]);
  const loadError = resourceError ?? "";
  async function createResource() {
    const cleanName = name.trim();
    if (!cleanName) return;
    setBusyKey(`create:${activeType}`);
    setError("");
    try {
      const data = await api.post<ResourceResponse>("/api/docker/resources", {
        type: activeType,
        action: "create",
        name: cleanName,
        driver: driver.trim() || defaultDriver,
        ...(serverId ? { serverId } : {}),
      });
      if (data.error) throw new Error(data.error);
      if (data && typeof data === "object" && data.ok === false) {
        throw new Error(
          typeof data.message === "string"
            ? data.message
            : t("dockerResources.error.create"),
        );
      }
      clearIfUnchanged(setName, name, "");
      if (currentServerIdRef.current === serverId) {
        await fetchResources();
      }
    } catch (err) {
      setError(
        getErrorMessage(err, t("dockerResources.error.create")),
      );
    } finally {
      setBusyKey(null);
    }
  }
  async function inspectResource(type: ResourceType, itemName: string) {
    const requestedServerId = serverId;
    setBusyKey(`inspect:${type}:${itemName}`);
    setError("");
    try {
      const data = await api.get<ResourceResponse>(
        `/api/docker/resources?type=${type}&name=${encodeURIComponent(itemName)}${serverId ? `&serverId=${serverId}` : ""}`,
      );
      if (data.error) throw new Error(data.error);
      // Another server may be open by now: its view must not show (under the
      // same resource name) what this one returned.
      if (currentServerIdRef.current !== requestedServerId) return;
      setDetail({
        title: t("dockerResources.inspect.title", { kind: resourceKind(type), name: itemName }),
        json: JSON.stringify(data.data, null, 2),
      });
    } catch (err) {
      if (currentServerIdRef.current !== requestedServerId) return;
      setError(
        getErrorMessage(err, t("dockerResources.error.inspect")),
      );
    } finally {
      setBusyKey(null);
    }
  }
  async function confirmDeleteResource() {
    if (!pendingDelete || pendingDelete.serverId !== serverId) return;
    const { type, name: itemName, serverId: targetId } = pendingDelete;
    setBusyKey(`delete:${type}:${itemName}`);
    setError("");
    setDeleteError("");
    try {
      const data = await api.post<ResourceResponse>("/api/docker/resources", {
        type,
        action: "delete",
        name: itemName,
        ...(targetId ? { serverId: targetId } : {}),
      });
      if (data.error) throw new Error(data.error);
      if (data && typeof data === "object" && data.ok === false) {
        throw new Error(
          typeof data.message === "string"
            ? data.message
            : t("dockerResources.error.delete"),
        );
      }
      setPendingDelete(null);
      if (currentServerIdRef.current === serverId) {
        await fetchResources();
      }
    } catch (err) {
      setDeleteError(getErrorMessage(err, t("dockerResources.error.delete")));
    } finally {
      setBusyKey(null);
    }
  }
  return {
    resourceKind, inspectResource, busyKey, setDeleteError, setPendingDelete, fetchResources, loading,
    error, loadError, networks, volumes, activeType, setActiveType, setDriver, name, setName, driver,
    defaultDriver, createResource, pendingDelete, deleteError, confirmDeleteResource, detail, setDetail,
  };
}

function HostResources({ serverId, serverLabel, canManage = true }: HostProps) {
  const { t } = useI18n();
  const {
    resourceKind, inspectResource, busyKey, setDeleteError, setPendingDelete, fetchResources, loading,
    error, loadError, networks, volumes, activeType, setActiveType, setDriver, name, setName, driver,
    defaultDriver, createResource, pendingDelete, deleteError, confirmDeleteResource, detail, setDetail,
  } = useHostResources(serverId);

  function renderList(
    type: ResourceType,
    items: Array<DockerNetwork | DockerVolume>,
  ) {
    const kind = resourceKind(type);
    return (
      <div className="space-y-2">
        {items.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            {t(
              type === "networks"
                ? "dockerResources.empty.networks"
                : "dockerResources.empty.volumes",
            )}
          </p>
        ) : null}
        {items.map((item) => {
          const itemName = resourceName(item);
          const key = `${type}:${itemName}`;
          return (
            <div data-inset=""
              key={key}
              className="p-3"
            >
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="truncate text-sm font-medium text-[var(--text-primary)]">
                    {itemName}
                  </p>
                  <p className="mt-1 truncate text-xs text-[var(--text-muted)]">
                    {resourceMeta(item)}
                  </p>
                </div>
                <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">
                  <ActionButton size="sm"
                    type="button"
                    variant="ghost"
                    aria-label={t("dockerResources.inspectAria", { kind, name: itemName })}
                    onClick={() => inspectResource(type, itemName)}
                    disabled={busyKey === `inspect:${key}`}>
                    {t("dockerResources.inspect")}
                  </ActionButton>
                  {!canManage || (type === "networks" && PREDEFINED_NETWORKS.has(itemName)) ? null : (
                  <ActionButton size="sm"
                    type="button"
                    variant="danger"
                    aria-label={t("dockerResources.deleteAria", { kind, name: itemName })}
                    onClick={() => {
                      setDeleteError("");
                      setPendingDelete({ serverId, type, name: itemName });
                    }}
                    disabled={busyKey === `delete:${key}`}>
                    {t("dockerResources.delete")}
                  </ActionButton>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <Card
      as="section"
      title={t("dockerResources.title")}
      description={t("dockerResources.desc")}
      actions={
        <ActionButton
          size="sm"
          variant="ghost"
          icon={<RefreshCw size={14} aria-hidden />}
          onClick={() => void fetchResources()}
          loading={loading}
        >
          {loading ? t("dockerResources.refreshBusy") : t("dockerResources.refresh")}
        </ActionButton>
      }
    >
      {error || loadError ? (
        <Notice
          tone="danger"
          className="mb-4"
          action={{ label: t("dockerResources.refresh"), onClick: () => void fetchResources(), disabled: loading }}
        >
          {error || loadError}
        </Notice>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="min-w-0">
          <div className="mb-2 flex items-center gap-2">
            <h3 className="ui-title-caption">{t("dockerResources.group.networks")}</h3>
            <CountBadge>{networks.length}</CountBadge>
          </div>
          {renderList("networks", networks)}
        </div>
        <div className="min-w-0">
          <div className="mb-2 flex items-center gap-2">
            <h3 className="ui-title-caption">{t("dockerResources.group.volumes")}</h3>
            <CountBadge>{volumes.length}</CountBadge>
          </div>
          {renderList("volumes", volumes)}
        </div>
      </div>
      {canManage && <div className="mt-4 grid gap-3 border-t border-[var(--border-subtle)] pt-4 sm:grid-cols-[10rem_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
        <FormField label={t("dockerResources.field.type")} htmlFor="docker-resource-type">
          <select
            id="docker-resource-type"
            aria-label={t("dockerResources.field.type")}
            value={activeType}
            onChange={(event) => {
              setActiveType(event.currentTarget.value as ResourceType);
              setDriver("");
            }}
            className={UI_INPUT}
          >
            <option value="networks">{t("dockerResources.kind.network")}</option>
            <option value="volumes">{t("dockerResources.kind.volume")}</option>
          </select>
        </FormField>
        <FormField label={t("dockerResources.field.name")} htmlFor="docker-resource-name">
          <input
            id="docker-resource-name"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder={t("dockerResources.field.name")}
            className={UI_INPUT}
          />
        </FormField>
        <FormField label={t("dockerResources.field.driver")} htmlFor="docker-resource-driver">
          <input
            id="docker-resource-driver"
            value={driver}
            onChange={(event) => setDriver(event.currentTarget.value)}
            placeholder={defaultDriver}
            className={cn(UI_INPUT, "font-mono")}
          />
        </FormField>
        <ActionButton
          variant="secondary"
          icon={<Plus size={16} aria-hidden />}
          onClick={() => void createResource()}
          disabled={!name.trim() || Boolean(busyKey)}
        >
          {t("dockerResources.create")}
        </ActionButton>
      </div>}
      <ConfirmDialog
        open={canManage && pendingDelete !== null}
        title={pendingDelete ? t("dockerResources.confirm.delete", { kind: resourceKind(pendingDelete.type), name: pendingDelete.name }) : ""}
        description={pendingDelete?.type === "volumes" ? (
          // A volume holds data (a database, uploads): deleting it is not undone, and the dialog said only where.
          <>
            <span className="block">{serverLabel || serverId || t("dockerPage.scope.hubHost")}</span>
            <Notice tone="danger" compact className="mt-2" data-testid="docker-volume-data-loss">
              {t("dockerResources.confirm.volumeDataLoss", { name: pendingDelete.name })}
            </Notice>
          </>
        ) : (serverLabel || serverId || t("dockerPage.scope.hubHost"))}
        cancelLabel={t("dockerResources.cancel")}
        confirmLabel={t("dockerResources.confirm")}
        busy={pendingDelete ? busyKey === `delete:${pendingDelete.type}:${pendingDelete.name}` : false}
        error={deleteError || undefined}
        onCancel={() => setPendingDelete(null)}
        onConfirm={confirmDeleteResource}
        closeOnBackdrop={false}
      />
      {detail ? (
        // In a dialog, over the page: drawn under the create form it opened out of sight, below the fold.
        <Dialog
          open
          size="xl"
          placement="top"
          onClose={() => setDetail(null)}
          title={detail.title}
          closeLabel={t("dockerResources.close")}
          panelProps={{ "data-testid": "docker-resource-inspect" }}
          footer={(
            <ActionButton variant="secondary" onClick={() => setDetail(null)}>
              {t("dockerResources.close")}
            </ActionButton>
          )}
        >
          <pre data-inset="" className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-xs text-[var(--text-secondary)]">{detail.json}</pre>
        </Dialog>
      ) : null}
    </Card>
  );
}
