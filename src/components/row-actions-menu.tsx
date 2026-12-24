"use client";

import { useCallback, useState, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { cn } from "@/lib/ui/cn";
import { ActionButton, ButtonLink } from "./action-button";
import { IconMore } from "./nav-icons";
import { AnchoredMenu, MenuItem, MenuSeparator } from "./ui/menu";

/** One action of a list row. */
export type RowAction = {
  label: string;
  /** What a button does; give `href` instead for a link to another page. */
  onSelect?: () => void;
  href?: string;
  /** Removes, disables or locks someone out: listed last in the menu, set apart, in the danger tone. */
  danger?: boolean;
  disabled?: boolean;
  /** Why it is disabled: said under it in the menu, and by the standing button when it is pressed. */
  note?: string;
  /** Its request is running: it cannot be chosen again, and the row's button shows a spinner. */
  busy?: boolean;
  /** The element that explains the standing button (e.g. why it is disabled). */
  describedBy?: string;
};

/** An action the row does not offer right now (no permission, wrong state) is left out as `false` or `null`. */
type RowActionEntry = RowAction | false | null | undefined;

const isAction = (entry: RowActionEntry): entry is RowAction => Boolean(entry);

/**
 * The "⋯" button of a row and its menu. The menu opens in a body portal, so a clipped card never cuts it off,
 * and above the button when the screen, or the phone's tab bar, leaves no room below.
 */
export function RowActionsMenu({ name, children, busy = false, triggerId }: {
  name: string;
  children: ReactNode;
  busy?: boolean;
  /** Lets a form that was opened from the menu hand focus back to the button when it closes. */
  triggerId?: string;
}) {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const close = useCallback(() => setAnchor(null), []);
  const label = t("ux.moreActions", { name });
  return <>
    <ActionButton id={triggerId} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={!!anchor} size="sm" variant="secondary" square
      loading={busy} icon={<IconMore size={16} aria-hidden />} onClick={e => setAnchor(anchor ? null : e.currentTarget)} />
    {anchor && <AnchoredMenu label={label} anchor={anchor} onClose={close}>{children}</AnchoredMenu>}
  </>;
}

function RowMenuItem({ action }: { action: RowAction }) {
  const shared = { danger: action.danger, disabled: action.disabled || action.busy, description: action.note };
  return action.href !== undefined
    ? <MenuItem {...shared} href={action.href}>{action.label}</MenuItem>
    : <MenuItem {...shared} onSelect={() => action.onSelect?.()}>{action.label}</MenuItem>;
}

/**
 * The actions of a list row, the same on every list and every screen: at most one stands on the row (`primary`:
 * what one most often wants, such as opening the output, running now or marking as read), every other one is in
 * the "⋯" menu at the row's end, the dangerous ones last, apart and in the danger tone. Confirmations stay with
 * the caller: an item's `onSelect` opens the dialog that asks.
 */
export function RowActions({ name, primary, items, className, menuTriggerId }: {
  /** What the row is: names the menu for screen readers ("More actions for {name}"). */
  name: string;
  primary?: RowActionEntry;
  items: RowActionEntry[];
  className?: string;
  /** The id of the "⋯" button, for handing focus back to it. */
  menuTriggerId?: string;
}) {
  const actions = items.filter(isAction);
  const safe = actions.filter((action) => !action.danger);
  const dangerous = actions.filter((action) => action.danger);
  if (!primary && actions.length === 0) return null;
  return (
    <div data-row-actions className={cn("flex shrink-0 items-center gap-2", className)}>
      {primary ? primary.href !== undefined ? (
        <ButtonLink href={primary.href} size="sm" variant="secondary" title={primary.note} aria-describedby={primary.describedBy}>
          {primary.label}
        </ButtonLink>
      ) : (
        <ActionButton size="sm" variant="secondary" onClick={primary.onSelect} loading={primary.busy} title={primary.note} aria-describedby={primary.describedBy}
          disabled={primary.disabled && !primary.note} blockedReason={primary.disabled ? primary.note : undefined}>
          {primary.label}
        </ActionButton>
      ) : null}
      {actions.length > 0 ? (
        <RowActionsMenu name={name} busy={actions.some((action) => action.busy)} triggerId={menuTriggerId}>
          {safe.map((action) => <RowMenuItem key={action.label} action={action} />)}
          {safe.length > 0 && dangerous.length > 0 ? <MenuSeparator /> : null}
          {dangerous.map((action) => <RowMenuItem key={action.label} action={action} />)}
        </RowActionsMenu>
      ) : null}
    </div>
  );
}
