import type { SshTerminalTab } from "@/components/ssh-terminal-manager";
import { SSH_TERMINAL_RESUME_WINDOW_MS } from "@/components/ssh-terminal-keep-alive";

/**
 * The terminal tabs a page had open, so that a reload (or a phone that dropped the page while locked) offers
 * them again: the server, its name and address and which session of it each tab was. Nothing secret: the shell
 * a tab takes up again is named by the resume id the terminal keeps under its own key in the same storage.
 * Kept in this browser tab's session storage, per account and customer, as long as the gateway keeps the shells.
 */
const KEY_PREFIX = "vch-terminal-tabs:";

type StoredTab = Pick<SshTerminalTab, "id" | "serverId" | "serverName" | "host" | "operatingSystem" | "sessionOrdinal" | "freshSession">;
type StoredTabs = { savedAt: number; tabs: StoredTab[] };

/** The account and customer this page shows, as the shell stamps them on the document; null before sign-in. */
export function terminalTabsKey(dataset: DOMStringMap = document.documentElement.dataset): string | null {
  const { preferencesUser, preferencesTeam } = dataset;
  return preferencesUser && preferencesTeam !== undefined ? `${KEY_PREFIX}${JSON.stringify([preferencesUser, preferencesTeam])}` : null;
}

/** Remembers the open SSH tabs (a remote desktop is not taken up again: Windows decides that itself). */
export function saveTerminalTabs(storage: Storage, key: string, tabs: readonly SshTerminalTab[], now: number) {
  const kept: StoredTab[] = tabs
    .filter((tab) => (tab.kind ?? "ssh") === "ssh")
    .map(({ id, serverId, serverName, host, operatingSystem, sessionOrdinal, freshSession }) => ({ id, serverId, serverName, host, operatingSystem, sessionOrdinal, freshSession }));
  try {
    if (kept.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify({ savedAt: now, tabs: kept } satisfies StoredTabs));
  } catch {
    // Storage refused (private mode, quota): the tabs are simply not offered after a reload.
  }
}

/** The page is going away (reload, another site, a phone dropping it): its shells are kept from this moment on. */
export function stampTerminalTabs(storage: Storage, key: string, now: number) {
  const stored = readStored(storage, key);
  if (stored) saveTerminalTabs(storage, key, stored.tabs.map(asTab), now);
}

/** The tabs still worth offering, and until when; nothing when the gateway no longer keeps their shells. */
export function loadTerminalTabs(storage: Storage, key: string, now: number): { tabs: SshTerminalTab[]; expiresAt: number } | null {
  const stored = readStored(storage, key);
  if (!stored) return null;
  const expiresAt = stored.savedAt + SSH_TERMINAL_RESUME_WINDOW_MS;
  if (expiresAt <= now || stored.tabs.length === 0) {
    forgetTerminalTabs(storage, key);
    return null;
  }
  return { tabs: stored.tabs.map(asTab), expiresAt };
}

export function forgetTerminalTabs(storage: Storage, key: string) {
  try { storage.removeItem(key); } catch { /* Storage refused: nothing was kept either. */ }
}

function asTab(tab: StoredTab): SshTerminalTab {
  return { ...tab, kind: "ssh", status: "connecting" };
}

function readStored(storage: Storage, key: string): StoredTabs | null {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const { savedAt, tabs } = parsed as Partial<StoredTabs>;
    if (typeof savedAt !== "number" || !Array.isArray(tabs)) return null;
    const valid = tabs.filter((tab): tab is StoredTab => Boolean(tab) && typeof tab.id === "string" && typeof tab.serverId === "string"
      && typeof tab.serverName === "string" && typeof tab.host === "string");
    return { savedAt, tabs: valid };
  } catch {
    return null;
  }
}
