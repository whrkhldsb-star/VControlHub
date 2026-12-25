/** The address and state of an entry on its way off the history (`dropHistoryEntry`), and what happens once it is off. */
let leaving: ReturnType<typeof currentEntry> | null = null;
let land: ((event: PopStateEvent) => void) | null = null;
let watching = false;

/**
 * Called before the router starts (`instrumentation-client.ts`). A browser calls the listeners of `window` in the order
 * they were added, asked for the capture phase or not, so only the first one can keep a step from the others.
 */
export function watchHistorySteps(): void {
  if (watching) return;
  watching = true;
  window.addEventListener("popstate", (event) => land?.(event), true);
}

/** An entry is on its way off the history: when the step lands, it still sets the address. */
export function historyStepUnderway(): boolean {
  return leaving !== null;
}

function currentEntry() {
  const { href, pathname } = window.location;
  return { href, pathname, state: (window.history.state ?? {}) as Record<string, unknown> };
}

/**
 * Replace the current URL without adding a history entry, keeping the Next.js
 * router in sync. Next's patched replaceState treats a state object carrying
 * its `__NA`/`_N` markers as one of its own calls and skips recording the URL,
 * so a later `router.refresh()` restores the old URL and silently drops the
 * change (a settings tab hash, list filters). Dropping just those markers
 * keeps the rest of the state while Next re-adds its internals and adopts
 * the new URL.
 *
 * Refresh after the URL has changed, not before: a `router.refresh()` still
 * under way for another query string is answered for the wrong page, and Next
 * then loads the document again or keeps the old one on screen.
 */
export function replaceBrowserUrl(url: string): void {
  const { __NA: _na, _N: _n, ...state } = currentEntry().state;
  window.history.replaceState(state, "", url);
  if (leaving) leaving = currentEntry();
}

/**
 * Take the top entry, one pushed only to catch the browser's Back, off the history without anybody noticing: its
 * address and state (less `marker`) move to the entry below, and no other listener hears of the step. Next would answer
 * it by restoring the page that entry was written for, which breaks a `router.refresh()` under way, and the filters
 * kept in the address would go back to what they were.
 */
export function dropHistoryEntry(marker: string, onSettled: () => void): void {
  watchHistorySteps();
  const settle = () => {
    clearTimeout(giveUp);
    leaving = null;
    land = null;
    onSettled();
  };
  land = (event) => {
    const { href, pathname, state: { [marker]: _marker, ...state } } = leaving!;
    // Anything but the entry right below is a navigation that came first; it is answered as usual.
    if (!window.history.state?.[marker] && window.location.pathname === pathname) {
      event.stopImmediatePropagation();
      window.history.replaceState(state, "", href);
    }
    settle();
  };
  leaving = currentEntry();
  const giveUp = setTimeout(settle, 2_000);
  window.history.back();
}
