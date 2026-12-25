import { screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";

/** The "More actions" button of a row (`RowActions`), in either language. */
export const MORE_ACTIONS = / 的更多操作$|^More actions for /;

/**
 * A row shows at most one action; the others are in its "More actions" menu. Opens the menu of the row inside
 * `scope` (the page's only row when no scope is given) and returns the item named `name`.
 */
export async function openRowMenuItem(actor: UserEvent, name: string | RegExp, scope: HTMLElement = document.body) {
  await actor.click(within(scope).getByRole("button", { name: MORE_ACTIONS }));
  return screen.findByRole("menuitem", { name });
}
