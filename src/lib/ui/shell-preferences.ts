"use client";

/**
 * Per-browser shell preferences: collapsed sidebar, pinned pages, open nav
 * groups and recently visited pages. Stored in localStorage (the collapsed
 * state also in a cookie so the server renders the right width); every
 * storage access tolerates private mode and disabled storage.
 */
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { isRecord } from "@/lib/type-guards";

const PINS_KEY = "vch:nav-pins";
const GROUPS_KEY = "vch:nav-groups";
const RECENT_KEY = "vch:recent-pages";
/** Every localStorage key this module owns (used to clear on account change). */
export const SHELL_PREFERENCE_KEYS = [PINS_KEY, GROUPS_KEY, RECENT_KEY] as const;
export const SIDEBAR_COOKIE = "vch-sidebar";
const CHANGE_EVENT = "vch:shell-preferences";
const RECENT_LIMIT = 6;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage unavailable: the preference lasts for this page only.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(callback: () => void) {
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

/* Snapshots must be referentially stable between reads of the same value. */
const snapshotCache = new Map<string, { raw: string | null; value: unknown }>();
function cachedSnapshot<T>(key: string, fallback: T): T {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    raw = null;
  }
  const cached = snapshotCache.get(key);
  if (cached && cached.raw === raw) return cached.value as T;
  let value: T = fallback;
  try {
    value = raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    value = fallback;
  }
  snapshotCache.set(key, { raw, value });
  return value;
}

const EMPTY_LIST: string[] = [];
const EMPTY_MAP: Record<string, unknown> = {};

/**
 * Drop every shell preference stored for the previous browser user.
 * Pins, open groups and recent pages reveal which pages an account visited;
 * when PreferenceCacheSession detects an account switch or a sign-out it
 * clears these keys alongside the per-user preferences cache, and resets the
 * in-memory snapshot cache so useSyncExternalStore re-reads from storage.
 */
export function clearShellPreferences() {
  try {
    for (const key of SHELL_PREFERENCE_KEYS) window.localStorage.removeItem(key);
  } catch {
    // Storage unavailable: nothing persisted, nothing to clear.
  }
  snapshotCache.clear();
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/* ── Pinned pages ─────────────────────────────────────────────────────── */

export function useNavPins() {
  const pins = useSyncExternalStore(subscribe, () => cachedSnapshot<string[]>(PINS_KEY, EMPTY_LIST), () => EMPTY_LIST);
  const toggle = useCallback((href: string) => {
    const current = readJson<string[]>(PINS_KEY, []);
    writeJson(PINS_KEY, current.includes(href) ? current.filter((entry) => entry !== href) : [...current, href]);
  }, []);
  return { pins: Array.isArray(pins) ? pins : EMPTY_LIST, toggle };
}

/* ── Open navigation groups ───────────────────────────────────────────── */

function knownGroupChoices(value: unknown, knownIds: readonly string[]): Partial<Record<string, boolean>> {
  const choices: Record<string, boolean> = {};
  if (!isRecord(value)) return choices;
  for (const id of knownIds) {
    if (typeof value[id] === "boolean") choices[id] = value[id];
  }
  return choices;
}

/**
 * The groups someone opened or closed, by group id. Only a yes or no stored for one of `knownIds` counts: a
 * choice left under the id of a group that was renamed or split is ignored and dropped at the next write, so it
 * can neither hide a group nor return to a later group that reuses the id. Pass a stable array.
 */
export function useNavGroupState(knownIds: readonly string[]) {
  const stored = useSyncExternalStore(subscribe, () => cachedSnapshot<unknown>(GROUPS_KEY, EMPTY_MAP), () => EMPTY_MAP);
  const groups = useMemo(() => knownGroupChoices(stored, knownIds), [stored, knownIds]);
  const setOpen = useCallback((id: string, open: boolean) => {
    writeJson(GROUPS_KEY, { ...knownGroupChoices(readJson<unknown>(GROUPS_KEY, {}), knownIds), [id]: open });
  }, [knownIds]);
  return { groups, setOpen };
}

/* ── Recently visited pages ───────────────────────────────────────────── */

export function recordRecentPage(href: string) {
  const current = readJson<string[]>(RECENT_KEY, []);
  if (current[0] === href) return;
  writeJson(RECENT_KEY, [href, ...current.filter((entry) => entry !== href)].slice(0, RECENT_LIMIT));
}

export function useRecentPages() {
  const recent = useSyncExternalStore(subscribe, () => cachedSnapshot<string[]>(RECENT_KEY, EMPTY_LIST), () => EMPTY_LIST);
  return Array.isArray(recent) ? recent : EMPTY_LIST;
}

/* ── Collapsed sidebar ────────────────────────────────────────────────── */

function readCollapsed() {
  return typeof document !== "undefined" && document.documentElement.dataset.sidebar === "collapsed";
}

export function setSidebarCollapsed(collapsed: boolean) {
  document.documentElement.dataset.sidebar = collapsed ? "collapsed" : "expanded";
  const secure = window.location.protocol === "https:" ? "; secure" : "";
  document.cookie = `${SIDEBAR_COOKIE}=${collapsed ? "collapsed" : "expanded"}; path=/; max-age=31536000; samesite=lax${secure}`;
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function toggleSidebarCollapsed() {
  setSidebarCollapsed(!readCollapsed());
}

export function useSidebarCollapsed() {
  return useSyncExternalStore(subscribe, readCollapsed, () => false);
}
