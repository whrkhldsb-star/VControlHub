import { beginScopeSwitchRelease, endScopeSwitchRelease, finishScopeSwitchRelease } from "@/lib/forms/active-work-guard";
import { recordActiveTeam } from "./use-team-directory";
import { api } from "@/lib/http/api-client";
import { randomId } from "@/lib/ui/random-id";

/*
 * The active customer is one cookie for the whole browser, while every tab keeps showing the customer it was
 * rendered for. A switch is therefore announced to the other tabs (BroadcastChannel, with a localStorage write
 * as the fallback and for tabs that were frozen), and a tab that shows another customer is blocked until it reloads.
 */
export const CUSTOMER_SCOPE_CHANNEL = "vch-customer-scope";
export const CUSTOMER_SCOPE_STORAGE_KEY = "vch-customer-scope";
export const CUSTOMER_SCOPE_LOCAL_EVENT = "vch-customer-scope-local";

export type CustomerScopeMessage = {
  /** The tab that switched; it never blocks itself. */
  tabId: string;
  userId: string;
  teamId: string | null;
  /** Customer name for the banner; null for "all customers". */
  name: string | null;
  at: number;
};

/** This tab, in the messages it sends. */
export const TAB_ID = randomId();

export function parseCustomerScopeMessage(raw: unknown): CustomerScopeMessage | null {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== "object") return null;
  const message = value as Record<string, unknown>;
  if (typeof message.tabId !== "string" || typeof message.userId !== "string" || typeof message.at !== "number") return null;
  if (message.teamId !== null && typeof message.teamId !== "string") return null;
  return {
    tabId: message.tabId,
    userId: message.userId,
    teamId: message.teamId,
    name: typeof message.name === "string" ? message.name : null,
    at: message.at,
  };
}

/** Tell the other tabs of this browser that the active customer changed. */
export function announceCustomerScope(teamId: string | null, name: string | null): void {
  if (typeof window === "undefined") return;
  const message: CustomerScopeMessage = {
    tabId: TAB_ID,
    userId: document.documentElement.dataset.preferencesUser ?? "",
    teamId,
    name,
    at: Date.now(),
  };
  // This tab is the one that is up to date now: drop whatever another tab announced before.
  window.dispatchEvent(new CustomEvent(CUSTOMER_SCOPE_LOCAL_EVENT));
  try {
    const channel = new BroadcastChannel(CUSTOMER_SCOPE_CHANNEL);
    channel.postMessage(message);
    channel.close();
  } catch { /* No BroadcastChannel: the storage event below reaches the other tabs. */ }
  try {
    window.localStorage.setItem(CUSTOMER_SCOPE_STORAGE_KEY, JSON.stringify(message));
  } catch { /* Storage blocked (private mode): BroadcastChannel alone has to do. */ }
}

/** Whether a tab rendered for `renderedTeamId` is out of date after `message`. */
export function isCustomerScopeStale(message: CustomerScopeMessage | null, userId: string, renderedTeamId: string | null): boolean {
  return message !== null && message.tabId !== TAB_ID && message.userId === userId && message.teamId !== renderedTeamId;
}

/**
 * Makes the session work in another customer, or in all of them (null): the one way the browser does it. The guards of
 * unsaved work step aside for the reload that follows, and the other tabs are told, for what is written there would
 * land under this customer. Where to go next (refresh, reload, another page) is the caller's.
 */
export async function switchCustomer(teamId: string | null, name: string | null): Promise<void> {
  beginScopeSwitchRelease();
  try {
    await api.post("/api/teams/switch", { teamId });
  } catch (cause) {
    endScopeSwitchRelease();
    throw cause;
  }
  recordActiveTeam(teamId);
  finishScopeSwitchRelease();
  announceCustomerScope(teamId, name);
}
