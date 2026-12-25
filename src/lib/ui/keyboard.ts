/**
 * Keyboard helpers shared by Enter-handling inputs.
 *
 * Browsers signal an active IME composition (Chinese/Japanese/… input
 * methods) on the keydown that confirms a candidate: `isComposing` is set,
 * and legacy engines report `keyCode === 229` instead. Treat such events as
 * "text, not a command": an Enter that confirms a candidate must never send
 * a message, submit a search, or navigate a list.
 */
/**
 * Where the focused element takes every key itself: a shell, an editor, a remote desktop, or a region marked
 * `data-shortcuts-ignore`. The page's own shortcuts (its single keys and ⌘K / Ctrl+K) stay out of them: in a
 * remote desktop a "/" or a "g d" typed for Windows opened the page's search or left the page.
 */
export const KEY_OWNER_SELECTOR = ".xterm, .cm-editor, .monaco-editor, [data-rdp-panel], [data-shortcuts-ignore]";

export function isInsideKeyOwner(target: EventTarget | null): boolean {
  return typeof Element !== "undefined" && target instanceof Element && target.closest(KEY_OWNER_SELECTOR) !== null;
}

export function isImeComposition(event: {
  nativeEvent?: { isComposing?: boolean };
  keyCode?: number;
}): boolean {
  return event.nativeEvent?.isComposing === true || event.keyCode === 229;
}
