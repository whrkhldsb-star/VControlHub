"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ClipboardList, Plus, Server } from "@/components/icons";
import { IconCode, IconKey } from "@/components/nav-items";
import { SegmentedTabs } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { replaceBrowserUrl } from "@/lib/browser-history";

type PanelKey = "nodes" | "command" | "create" | "sshkeys" | "batch";

const actions = [
  { key: "nodes", labelKey: "serversPage.tabs.overview", icon: <Server size={18} /> },
  { key: "command", labelKey: "serversPage.tabs.command", icon: <IconCode /> },
  { key: "create", labelKey: "serversPage.tabs.addVps", icon: <Plus size={18} /> },
  { key: "sshkeys", labelKey: "serversPage.tabs.addKey", icon: <IconKey /> },
  { key: "batch", labelKey: "serversPage.tabs.batch", icon: <ClipboardList size={18} /> },
] satisfies { key: PanelKey; labelKey: string; icon: ReactNode }[];

export function ServerTabLayout({
  nodesPanel, commandPanel, createPanel, sshKeysPanel, batchPanel, initialPanel = "nodes", selectedServerId,
}: {
  nodesPanel: ReactNode;
  commandPanel?: ReactNode;
  createPanel?: ReactNode;
  sshKeysPanel?: ReactNode;
  batchPanel?: ReactNode;
  initialPanel?: PanelKey;
  selectedServerId?: string;
}) {
  const { t } = useI18n();
  const id = useId();
  const [selected, setSelected] = useState<PanelKey>(initialPanel);
  const panels = { nodes: nodesPanel, command: commandPanel, create: createPanel, sshkeys: sshKeysPanel, batch: batchPanel };
  const available = actions.filter((action) => panels[action.key] != null && panels[action.key] !== false);
  const availableKeys = available.map((action) => action.key).join(",");
  const active = available.find((action) => action.key === selected) ?? available[0];

  const [visited, setVisited] = useState<PanelKey[]>([]);
  if (active && !visited.includes(active.key)) setVisited([...visited, active.key]);

  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A client-side link to a server changes the query without firing hashchange.
    const applyHash = () => {
      const key = window.location.hash.replace(/^#servers-/, "") as PanelKey;
      if (availableKeys.split(",").includes(key)) {
        setSelected(key);
        // "Add server" at the top of the page: on a phone its form began below the screen.
        if (key !== "nodes") root.current?.scrollIntoView?.({ block: "start" });
      } else if (selectedServerId) setSelected("nodes");
    };
    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, [availableKeys, selectedServerId]);

  if (!active) return null;
  return (
    <div ref={root} className="scroll-mt-20 space-y-5">
      <SegmentedTabs
        ariaLabel={t("serversPage.quickActionsAria")}
        value={active.key}
        onChange={(key) => {
          setSelected(key as PanelKey);
          replaceBrowserUrl(`#servers-${key}`);
        }}
        items={available.map((action) => ({
          id: action.key, tabId: `${id}-${action.key}-tab`, panelId: `${id}-${action.key}-panel`,
          label: t(action.labelKey), icon: action.icon,
        }))}
      />
      {available.filter(({ key }) => visited.includes(key)).map(({ key }) => (
        <div key={key} hidden={active.key !== key} role="tabpanel" id={`${id}-${key}-panel`} aria-labelledby={`${id}-${key}-tab`} tabIndex={0} className="min-h-48 min-w-0">
          {panels[key]}
        </div>
      ))}
    </div>
  );
}
