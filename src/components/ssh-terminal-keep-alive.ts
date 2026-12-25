/**
 * Whether a terminal asks the proxy to keep its shell alive across a dropped
 * browser connection (phone screen lock, network hand-over) so a reconnect
 * continues the same session. Kept in this browser next to the other
 * terminal preferences. Client-safe.
 */
export const SSH_TERMINAL_KEEP_ALIVE_KEY = "ssh-terminal-keep-alive";
export const DEFAULT_SSH_TERMINAL_KEEP_ALIVE = true;

export function parseSshTerminalKeepAlive(raw: string | null): boolean {
  if (raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  return DEFAULT_SSH_TERMINAL_KEEP_ALIVE;
}

export function readSshTerminalKeepAlive(storage: Storage): string | null {
  return storage.getItem(SSH_TERMINAL_KEEP_ALIVE_KEY);
}

const RESUME_KEY_PREFIX = "ssh-terminal-resume:";
const TAB_RESUME_KEY_PREFIX = "ssh-terminal-resume-tab:";

/**
 * How long the gateway keeps a shell whose page went away (its detach time, 10 minutes unless the platform
 * changes it): the tabs a reloaded page offers to take up again are forgotten after it.
 */
export const SSH_TERMINAL_RESUME_WINDOW_MS = 10 * 60_000;

/**
 * A new terminal starts empty. A tab the page restores after a reload (same tab id) takes up its own shell; any
 * other first terminal of a server is offered the server's most recent surviving shell.
 */
export function createTerminalResumeGroup(storage?: () => Storage | null) {
  const shells = new Map<string, { serverId: string; resumeId: string }>();
  return (serverId: string, tabId: string, fresh: boolean) => {
    const persisted = sshTerminalResumeStore(serverId, storage);
    const own = resumeSlot(`${TAB_RESUME_KEY_PREFIX}${tabId}`, storage);
    return {
      load() {
        const saved = shells.get(tabId);
        if (saved) return saved.resumeId;
        const resumeId = own.load() ?? (fresh ? null : persisted.load());
        if (resumeId) shells.set(tabId, { serverId, resumeId });
        return resumeId;
      },
      save(resumeId: string | null) {
        const previous = shells.get(tabId);
        shells.delete(tabId);
        own.save(resumeId);
        if (resumeId) {
          shells.set(tabId, { serverId, resumeId });
          persisted.save(resumeId);
        } else if (previous && persisted.load() === previous.resumeId) {
          const survivor = Array.from(shells.values()).findLast(shell => shell.serverId === serverId);
          persisted.save(survivor?.resumeId ?? null);
        }
      },
    };
  };
}

/**
 * The resumable shell of one server's terminal, kept in this tab's session
 * storage so a reloaded page continues it. A duplicated tab copies it: the
 * gateway then hands the shell to whichever tab connects last and tells the
 * other one so.
 */
export function sshTerminalResumeStore(serverId: string, storage?: () => Storage | null) {
  return resumeSlot(`${RESUME_KEY_PREFIX}${serverId}`, storage);
}

function resumeSlot(key: string, storage: () => Storage | null = () => window.sessionStorage) {
  return {
    load(): string | null {
      try {
        const value = storage()?.getItem(key) ?? null;
        return value && /^[a-f0-9]{32}$/.test(value) ? value : null;
      } catch {
        return null;
      }
    },
    save(id: string | null) {
      try {
        if (id) storage()?.setItem(key, id);
        else storage()?.removeItem(key);
      } catch {
        // Unavailable storage: the shell is still resumable within this page.
      }
    },
  };
}
