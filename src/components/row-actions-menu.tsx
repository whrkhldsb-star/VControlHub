"use client";

import { useCallback, useState, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "./action-button";
import { AnchoredMenu } from "./ui/menu";

/** Portal placement keeps actions reachable inside clipped cards and responsive tables. */
export function RowActionsMenu({ name, children }: { name: string; children: ReactNode }) {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const close = useCallback(() => setAnchor(null), []);
  const label = t("ux.moreActions", { name });
  return <>
    <ActionButton aria-label={label} title={label} aria-haspopup="menu" aria-expanded={!!anchor} size="sm" variant="secondary"
      onClick={e => setAnchor(anchor ? null : e.currentTarget)}><span aria-hidden>•••</span></ActionButton>
    {anchor && <AnchoredMenu label={label} anchor={anchor} onClose={close}>{children}</AnchoredMenu>}
  </>;
}
