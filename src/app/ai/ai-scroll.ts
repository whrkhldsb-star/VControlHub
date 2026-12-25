/**
 * Scrolling for the AI chat that moves only the container it is given.
 *
 * `Element.scrollIntoView()` scrolls every scrollable ancestor up to the window: following the transcript with it
 * pulled the whole page (the shell, the composer, the mobile navigation) upward on phones and desktops. The
 * transcript owns its viewport instead, and these helpers set that viewport's scroll position and nothing else.
 */

/** Within this distance from the bottom the transcript counts as "at the bottom": it follows new content. */
export const STICK_TO_BOTTOM_PX = 64;
/** Scrolled further up than this, the "jump to latest" button appears. */
export const JUMP_BUTTON_PX = 200;

type ScrollMetrics = { scrollHeight: number; scrollTop: number; clientHeight: number };

/** How far the viewport's bottom edge is from the end of its content. */
export function distanceFromBottom(el: ScrollMetrics): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

/** Show the end of the container's content (smoothly for a click, at once while content streams in). */
export function scrollContainerToBottom(el: HTMLElement | null, smooth = false): void {
  if (!el) return;
  if (smooth && typeof el.scrollTo === "function") {
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    return;
  }
  el.scrollTop = el.scrollHeight;
}

/** The nearest ancestor of `el` that scrolls vertically, or null when there is none (or nothing to scroll). */
export function scrollParentOf(el: HTMLElement | null): HTMLElement | null {
  if (typeof window === "undefined") return null;
  let node = el?.parentElement ?? null;
  while (node && node !== document.body && node !== document.documentElement) {
    const { overflowY } = window.getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(overflowY) && node.scrollHeight > node.clientHeight) return node;
    node = node.parentElement;
  }
  return null;
}

/** Bring `el` to the middle of its own scroll container, without moving the page or any other ancestor. */
export function scrollIntoContainer(el: HTMLElement | null, smooth = true): void {
  if (!el) return;
  const parent = scrollParentOf(el);
  if (!parent) return;
  const box = el.getBoundingClientRect();
  const frame = parent.getBoundingClientRect();
  const top = Math.max(0, box.top - frame.top + parent.scrollTop - (parent.clientHeight - box.height) / 2);
  if (smooth && typeof parent.scrollTo === "function") parent.scrollTo({ top, behavior: "smooth" });
  else parent.scrollTop = top;
}
