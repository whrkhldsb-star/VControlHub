"use client";

import { useEffect, useRef, useState } from "react";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import type { ServerOption } from "./docker-helpers";
import { useDockerActions } from "./use-docker-actions";
import { useDockerInventory, useDockerLogs, useDockerStats } from "./use-docker-resources";

export type { ContainerAction, ProjectAction, PendingDisruption } from "./use-docker-actions";

export function useDockerPage(
  initialServers: { id: string; name: string; host: string }[],
  /**
   * Whether the viewer may act on the hub host's own Docker daemon. The API
   * answers 403 for everyone else (see `assertHubHostDockerAccess`), so a
   * tenant-level operator starts on their first server instead of on a scope
   * they cannot read.
   */
  canManageHubHost = true,
) {
  const [serverList] = useState<ServerOption[]>(initialServers);
  const { state: dockerUrl, patch: patchDockerUrl } = useUrlQueryState({ server: "", serverId: "" });
  const fallbackServerId = canManageHubHost ? "" : (initialServers[0]?.id ?? "");
  const selectedServerId = dockerUrl.server || dockerUrl.serverId || fallbackServerId;
  const invalidTarget = Boolean(selectedServerId && !serverList.some(s => s.id === selectedServerId));
  const selectedServerIdRef = useRef(selectedServerId);
  const inventory = useDockerInventory(selectedServerId, invalidTarget, canManageHubHost);
  const { resetActions, ...actions } = useDockerActions(
    selectedServerId, selectedServerIdRef, inventory.fetchContainers, inventory.grouped,
  );
  const logs = useDockerLogs(selectedServerId, selectedServerIdRef);
  const { closeLogsDialog } = logs;
  const stats = useDockerStats(inventory.containers, selectedServerId);

  // Cover browser history navigation as well as the target picker.
  useEffect(() => {
    selectedServerIdRef.current = selectedServerId;
    resetActions();
    closeLogsDialog();
  }, [selectedServerId, resetActions, closeLogsDialog]);

  const setSelectedServerId = (value: string) => {
    selectedServerIdRef.current = value;
    resetActions();
    closeLogsDialog();
    patchDockerUrl({ server: value, serverId: "" });
  };

  return {
    ...inventory, ...actions, ...logs, ...stats,
    invalidTarget, serverList, selectedServerId, setSelectedServerId,
  };
}
