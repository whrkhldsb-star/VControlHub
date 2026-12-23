"use client";

import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Dialog } from "@/components/ui/dialog";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import type { ToolApprovalNeeded } from "./ai-types";

const narrow = () => window.matchMedia?.("(max-width: 639px)");
function subscribe(onChange: () => void) {
  const query = narrow();
  query?.addEventListener?.("change", onChange);
  return () => query?.removeEventListener?.("change", onChange);
}

export function useApprovalSheet() {
  return useSyncExternalStore(subscribe, () => narrow()?.matches ?? false, () => false);
}

export function AiApprovalSheet({ approvals, highlighted, onClose, renderCard }: {
  approvals: ToolApprovalNeeded[];
  highlighted?: string | null;
  onClose: () => void;
  renderCard: (approval: ToolApprovalNeeded) => ReactNode;
}) {
  const { t } = useI18n();
  const title = t("aiPage.pendingApprovalsTitle");
  const [selected, setSelected] = useState(highlighted);
  const current = approvals.find((item) => item.actionId === selected) ?? approvals[0];
  if (!current) return null;
  return (
    <Dialog open onClose={onClose} placement="drawer" size="full" title={title}
      bodyClassName="flex flex-col overflow-hidden p-0">
      {approvals.length > 1 && (
        <div className="shrink-0 px-3 pt-2">
          <select data-input className={UI_INPUT} aria-label={title} value={current.actionId}
            onChange={(event) => setSelected(event.target.value)}>
            {approvals.map((item, index) => (
              <option key={item.actionId} value={item.actionId}>
                {index + 1} / {approvals.length} · {item.actionName} {item.server?.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {approvals.map((item) => (
        <div key={item.actionId} hidden={item !== current} data-approval-sheet="" className="min-h-0 flex-1">
          {renderCard(item)}
        </div>
      ))}
    </Dialog>
  );
}
