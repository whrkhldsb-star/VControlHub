/**
 * A confirmed name updates the picker; null removes the customer. A caller
 * with no confirmed result can still invalidate the entire directory.
 */
export const CUSTOMERS_CHANGED_EVENT = "vch:customers-changed";

export type CustomerChange = { id: string; name: string | null };

export function notifyCustomersChanged(change?: CustomerChange) {
  window.dispatchEvent(new CustomEvent(CUSTOMERS_CHANGED_EVENT, { detail: change }));
}
