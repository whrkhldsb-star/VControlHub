"use client";

import { useState } from "react";

import { StorageNodeList } from "@/components/storage/storage-node-list";
import { StorageNodeCreateForm } from "@/components/storage/storage-node-create-form";
import { useI18n } from "@/lib/i18n/use-locale";
import { isStorageDriverName } from "@/lib/storage/client";
import { ActionButton } from "@/components/action-button";
import { HardDrive } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";

type StorageNodeItem = {
  id: string;
  name: string;
  driver: string;
  basePath: string;
  isDefault: boolean;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  serverId?: string | null;
  connectionSummary: string;
  connectionHidden?: boolean;
  teamName?: string | null;
  directAccess: { mode: string; description: string; href: string | null };
  fileCount: number | string;
  healthStatus?: "UNKNOWN" | "HEALTHY" | "UNHEALTHY" | string | null;
  lastHealthCheckAt?: string | null;
  lastHealthError?: string | null;
  lastHealthLatencyMs?: number | null;
};

/**
 * Storage node management, opened from the page header: the drive itself
 * stays the page, and node health, edits and new nodes live one click away.
 */
export function StorageNodeManager({
  nodes,
  servers,
  canManageNodes,
}: {
  nodes: StorageNodeItem[];
  servers: Array<{ id: string; name: string; host: string; storageNodeId?: string | null }>;
  canManageNodes: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const counts = { LOCAL: 0, SFTP: 0, WEBDAV: 0, AGENT: 0 };
  for (const node of nodes) {
    if (isStorageDriverName(node.driver)) counts[node.driver]++;
  }

  return (
    <>
      <ActionButton variant="secondary" icon={<HardDrive aria-hidden />} onClick={() => setOpen(true)} aria-haspopup="dialog">
        {t(canManageNodes && !nodes.length ? "filesPage.manageDrives" : "storagePage.nodes.title")}
      </ActionButton>
      <Dialog
        size="full"
        placement="top"
        open={open}
        onClose={() => setOpen(false)}
        title={t("storagePage.nodes.title")}
        description={`${t("storagePage.nodes.summary", { total: nodes.length, local: counts.LOCAL, sftp: counts.SFTP })} · WebDAV ${counts.WEBDAV} · Agent ${counts.AGENT}`}
      >
        <div id="storage-nodes" className="flex flex-col gap-6">
          <StorageNodeList nodes={nodes} servers={servers} canManageNodes={canManageNodes} />
          {canManageNodes ? <StorageNodeCreateForm servers={servers} /> : null}
        </div>
      </Dialog>
    </>
  );
}
