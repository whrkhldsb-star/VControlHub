"use client";

/**
 * The customers of the session and the active one (`/api/teams`), as the shell shows them: the top bar names the
 * active customer and the sidebar switcher (rendered in the drawer and in the rail) lists them. One store serves
 * every reader, so a page load asks once and a switch made in one place is what every other place shows.
 */

import { useEffect, useSyncExternalStore } from "react";

import { api } from "@/lib/http/api-client";
import { CUSTOMERS_CHANGED_EVENT } from "@/lib/team/customers-changed";

export type TeamDirectoryEntry = { id: string; name: string };
export type TeamDirectory = { teams: TeamDirectoryEntry[]; currentTeamId: string | null };
export type TeamDirectoryState = {
  /** The last list the server confirmed: a failed refresh keeps it. */
  data: TeamDirectory | null;
  /** What the latest read failed with; null once a read succeeds. */
  error: unknown;
};

const EMPTY: TeamDirectoryState = { data: null, error: null };
let state = EMPTY;
let request: AbortController | null = null;
let readers = 0;
const listeners = new Set<() => void>();

function publish(next: TeamDirectoryState) {
  state = next;
  for (const listener of listeners) listener();
}

/** Reads the list again. A newer read supersedes one still in flight, so an older answer never lands last. */
export async function reloadTeamDirectory(): Promise<void> {
  request?.abort();
  const controller = new AbortController();
  request = controller;
  try {
    const data = await api.get<{ teams?: TeamDirectoryEntry[]; currentTeamId?: string | null }>("/api/teams", { signal: controller.signal });
    if (controller.signal.aborted) return;
    publish({ data: { teams: data.teams ?? [], currentTeamId: data.currentTeamId ?? null }, error: null });
  } catch (cause) {
    if (!controller.signal.aborted) publish({ ...state, error: cause });
  } finally {
    if (request === controller) request = null;
  }
}

/** The session now works in `teamId`: a read started before the switch must not put the old customer back. */
export function recordActiveTeam(teamId: string | null): void {
  request?.abort();
  request = null;
  if (state.data) publish({ ...state, data: { ...state.data, currentTeamId: teamId } });
}

const reloadOnChange = () => void reloadTeamDirectory();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The directory, read on the first mount of a reader and again whenever the customers change. When the last
 * reader goes (the shell unmounts, a sign-out), it is forgotten: the next session starts from the server.
 */
export function useTeamDirectory(enabled: boolean): TeamDirectoryState {
  const snapshot = useSyncExternalStore(subscribe, () => state, () => EMPTY);
  useEffect(() => {
    if (!enabled) return;
    readers += 1;
    if (readers === 1) window.addEventListener(CUSTOMERS_CHANGED_EVENT, reloadOnChange);
    if (!state.data && !request) void reloadTeamDirectory();
    return () => {
      readers -= 1;
      if (readers > 0) return;
      window.removeEventListener(CUSTOMERS_CHANGED_EVENT, reloadOnChange);
      request?.abort();
      request = null;
      publish(EMPTY);
    };
  }, [enabled]);
  return enabled ? snapshot : EMPTY;
}
