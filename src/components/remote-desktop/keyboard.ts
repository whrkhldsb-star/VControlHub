import type * as Guacamole from "guacamole-common-js";

import { createSoftKeyboard, type SoftKeyboard } from "@/components/rdp-soft-keyboard";
import { createStickyModifiers, type KeyAction, type Modifier, type ModifierStates } from "@/lib/rdp/sticky-modifiers";

/** Guacamole keysyms for the SAS (secure attention sequence) shortcut. */
const KEYSYM_CTRL = 0xffe3, KEYSYM_ALT = 0xffe9, KEYSYM_DELETE = 0xffff;
/** Guacamole keysyms of the two Shift keys. */
const KEYSYM_SHIFT_L = 0xffe1, KEYSYM_SHIFT_R = 0xffe2;
/** The Windows key, tapped on its own for the Start menu. */
const KEYSYM_WIN = 0xffeb;
/** Base64 chunk size for outbound clipboard text (must stay well under the WS frame cap). */
const CLIPBOARD_CHUNK = 3072;
/** Text limit shared by both clipboard directions. */
const MAX_CLIPBOARD_CHARS = 262_144;

/** What the row of extra keys above the on-screen keyboard asks of the open session. */
type ExtraKeyActions = {
  down(keysym: number): void;
  repeat(keysym: number): void;
  up(keysym: number): void;
  modifier(modifier: Modifier): void;
  start(): void;
};

export type DesktopKeyboardOptions = {
  localInput(): boolean;
  clipboardGeneration(): number;
  setKeyboardOpen(open: boolean): void;
  setModifierStates(states: ModifierStates): void;
  setClipboardError(error: string | null): void;
};

type KeyboardContext = {
  G: typeof Guacamole;
  client: Guacamole.Client;
  surface: HTMLDivElement;
  input: HTMLTextAreaElement;
  touch: boolean;
  isActive(): boolean;
  resetPointer(): void;
  resize(): void;
};

function attachDesktopClipboard(
  { client, surface, G, isActive }: KeyboardContext,
  { clipboardGeneration, setClipboardError }: DesktopKeyboardOptions,
  pasteShortcut: () => void,
) {
  client.onclipboard = (stream, mimetype) => {
    const generation = clipboardGeneration();
    const active = () => isActive() && generation === clipboardGeneration() && document.visibilityState !== "hidden" && document.hasFocus();
    if (!active()) { stream.sendAck("Inactive", G.Status.Code.UNSUPPORTED); return; }
    if (mimetype.split(";")[0] !== "text/plain") { stream.sendAck("Text only", G.Status.Code.UNSUPPORTED); return; }
    const reader = new G.StringReader(stream);
    let text: string | null = "";
    reader.ontext = chunk => {
      if (text === null) return;
      if (!active()) { text = null; stream.sendAck("Inactive", G.Status.Code.UNSUPPORTED); return; }
      if (text.length + chunk.length > MAX_CLIPBOARD_CHARS) {
        text = null;
        setClipboardError("rdp.error.clipboardSize");
        stream.sendAck("Clipboard too large", G.Status.Code.CLIENT_OVERRUN);
        return;
      }
      text += chunk;
      // guacd waits for each blob ACK before sending the next clipboard chunk.
      stream.sendAck("OK", G.Status.Code.SUCCESS);
    };
    reader.onend = () => {
      if (text === null || !active()) return;
      if (!navigator.clipboard) { setClipboardError("rdp.error.clipboardWrite"); return; }
      // A clipboard permission prompt can outlive this desktop or its focus.
      void navigator.clipboard.writeText(text).then(
        () => { if (active()) setClipboardError(null); },
        () => { if (active()) setClipboardError("rdp.error.clipboardWrite"); },
      );
    };
  };
  const paste = (event: ClipboardEvent) => {
    event.preventDefault();
    // WebKit can provide plain text while reporting an empty types list.
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    if (text.length > MAX_CLIPBOARD_CHARS) { setClipboardError("rdp.error.clipboardSize"); return; }
    setClipboardError(null);
    const stream = client.createClipboardStream("text/plain");
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += CLIPBOARD_CHUNK) {
      let binary = "";
      for (const byte of bytes.subarray(i, i + CLIPBOARD_CHUNK)) binary += String.fromCharCode(byte);
      stream.sendBlob(btoa(binary));
    }
    stream.sendEnd();
    pasteShortcut();
  };
  surface.addEventListener("paste", paste);
  return () => {
    surface.removeEventListener("paste", paste);
    client.onclipboard = null;
  };
}

export function attachDesktopKeyboard(context: KeyboardContext, options: DesktopKeyboardOptions) {
  const { G, client, surface, input, touch, resetPointer, resize } = context;
  const { localInput, setKeyboardOpen, setModifierStates } = options;
  const keyboard = new G.Keyboard(surface);
  const pasteKeys = new Set<number>();
  // The Ctrl/Alt/Shift/Win buttons above the on-screen keyboard are sticky: armed, they wrap the next key.
  const mods = createStickyModifiers(setModifierStates);
  const applyActions = (actions: KeyAction[]) => { for (const action of actions) client.sendKeyEvent(action.pressed ? 1 : 0, action.keysym); };
  /** What to release after a key that was pressed inside armed modifiers. */
  const releaseAfter = new Map<number, KeyAction[]>();
  // The on-screen keyboard of a touch screen: raised and lowered by its button only, never by a tap on the desktop.
  // While it is up the desktop keeps its size (the panel is half covered, and showing part of it is the way
  // Microsoft's app copes) and the extra keys above it are shown. When it goes, everything held is released.
  const softKeyboard: SoftKeyboard | null = touch ? createSoftKeyboard({
    input,
    surface,
    onChange: open => {
      setKeyboardOpen(open);
      if (!open) { applyActions(mods.reset()); resize(); }
    },
  }) : null;
  // Mac Command shortcuts use the Windows Control modifier.
  const remoteKeysym = (key: number) => key === 0xffe7 || key === 0xffe8 ? KEYSYM_CTRL : key;
  // The remote input method mode keeps the focus on the non-editable
  // desktop. A paste lands in the text field instead (Firefox and Safari
  // fire no paste event elsewhere); the focus then comes straight back.
  const returnFocus = () => setTimeout(() => {
    if (!localInput() && document.activeElement === input) surface.focus({ preventScroll: true });
  }, 0);
  // With the local input method, a lone Shift tap is that input method
  // switching between Chinese and English. Passed on, it switched the
  // remote input method as well, and letters typed as English were
  // composed by the remote one. A Shift press waits until a key or a
  // click needs it; a lone tap never reaches Windows.
  let heldShift: number | null = null;
  const flushShift = () => {
    if (heldShift === null) return;
    const key = heldShift;
    heldShift = null;
    client.sendKeyEvent(1, key);
  };
  keyboard.onkeydown = key => {
    const modifiers = keyboard.modifiers;
    const nativePaste = !modifiers.alt && (
      ((modifiers.ctrl || modifiers.meta) && (key === 0x76 || key === 0x56)) ||
      (modifiers.shift && key === 0xff63)
    );
    if (nativePaste) {
      pasteKeys.add(key);
      if (!localInput()) input.focus({ preventScroll: true });
      return true;
    }
    if (localInput() && heldShift === null && (key === KEYSYM_SHIFT_L || key === KEYSYM_SHIFT_R)) { heldShift = key; return false; }
    flushShift();
    const { before, after } = mods.wrap();
    applyActions(before);
    client.sendKeyEvent(1, remoteKeysym(key));
    if (after.length > 0) releaseAfter.set(key, after);
    return false;
  };
  keyboard.onkeyup = key => {
    if (pasteKeys.delete(key)) { returnFocus(); return; }
    if (key === heldShift) { heldShift = null; return; }
    client.sendKeyEvent(0, remoteKeysym(key));
    const after = releaseAfter.get(key);
    if (after) { releaseAfter.delete(key); applyActions(after); }
  };
  // Text composed by the local input method, or committed by it directly
  // (a "，", an on-screen keyboard word), is typed here. Guacamole's own
  // handling of these events stops typing direct input after the first
  // composition, and compositions after the first direct input — they
  // never reach it.
  let composing = false;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  const clearInput = () => {
    clearTimeout(clearTimer);
    // Never during a composition: clearing the field cancels it, and the
    // letters typed after that went to the remote input method instead.
    clearTimer = setTimeout(() => { if (!composing) input.value = ""; }, 0);
  };
  const typeText = (text: string) => { flushShift(); keyboard.type(text); };
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", event => {
    event.stopPropagation();
    composing = false;
    if (event.data) typeText(event.data);
    clearInput();
  });
  input.addEventListener("input", event => {
    event.stopPropagation();
    const { data, inputType, isComposing } = event as InputEvent;
    // Updates and the commit of a composition: compositionend types it.
    if (composing || isComposing || /composition/i.test(inputType ?? "")) return;
    if (data) typeText(data);
    clearInput();
  });

  const detachClipboard = attachDesktopClipboard(context, options, () => {
    // Clipboard data must precede the remote paste shortcut. Temporarily
    // release physical modifiers, then restore them until their real keyup.
    // A Shift press still held back is not down on the remote side.
    const modifiers = Object.keys(keyboard.pressed).map(Number).filter(key => key >= 0xffe1 && key <= 0xffee && key !== heldShift);
    for (const key of modifiers) client.sendKeyEvent(0, remoteKeysym(key));
    client.sendKeyEvent(1, KEYSYM_CTRL);
    client.sendKeyEvent(1, 0x76);
    client.sendKeyEvent(0, 0x76);
    client.sendKeyEvent(0, KEYSYM_CTRL);
    for (const key of modifiers) client.sendKeyEvent(1, remoteKeysym(key));
    returnFocus();
  });

  const sendCtrlAltDel = () => {
    client.sendKeyEvent(1, KEYSYM_CTRL);
    client.sendKeyEvent(1, KEYSYM_ALT);
    client.sendKeyEvent(1, KEYSYM_DELETE);
    client.sendKeyEvent(0, KEYSYM_DELETE);
    client.sendKeyEvent(0, KEYSYM_ALT);
    client.sendKeyEvent(0, KEYSYM_CTRL);
  };
  // The text field for the local input method, the desktop itself for the
  // remote one: a non-editable focus is what turns the local one off.
  // A touch screen's text field has the focus only while its keyboard is up; otherwise the desktop does
  // (a hardware keyboard still types into it, and no keyboard rises).
  const focus = () => (localInput() && (!softKeyboard || softKeyboard.isOpen()) ? input : surface).focus({ preventScroll: true });
  const applyInputMethod = () => {
    if (document.activeElement === input || document.activeElement === surface) focus();
  };
  // A mouse click focuses the keyboard input; a tap must not, or every
  // tap would pop the on-screen keyboard over the desktop.
  const pointerFocus = (event: PointerEvent) => { if (event.pointerType === "mouse") focus(); };
  const surfaceFocus = () => { if (!touch && localInput()) input.focus({ preventScroll: true }); };
  // Leaving the page or the desktop lets go of everything held — keys, mouse buttons, and the buttons a finger holds.
  const reset = () => { keyboard.reset(); resetPointer(); };
  // Moving between the desktop and its text field is not leaving it.
  const leave = (event: FocusEvent) => { if (event.relatedTarget !== input && event.relatedTarget !== surface) reset(); };
  surface.addEventListener("pointerdown", pointerFocus);
  surface.addEventListener("focus", surfaceFocus);
  input.addEventListener("blur", leave);
  surface.addEventListener("blur", leave);
  window.addEventListener("blur", reset);
  const visibility = () => { if (document.hidden) reset(); };
  document.addEventListener("visibilitychange", visibility);

  // The extra keys above the keyboard: Esc, Tab, arrows, F-keys and the sticky Ctrl/Alt/Shift/Win.
  const extraAfter = new Map<number, KeyAction[]>();
  const extraKeys: ExtraKeyActions = {
    down(keysym) {
      flushShift();
      const wrapped = mods.wrap();
      applyActions(wrapped.before);
      client.sendKeyEvent(1, keysym);
      if (wrapped.after.length > 0) extraAfter.set(keysym, wrapped.after);
    },
    // A held key repeats as a physical keyboard's does: Windows does not repeat what a remote client presses.
    repeat(keysym) { client.sendKeyEvent(1, keysym); },
    up(keysym) {
      client.sendKeyEvent(0, keysym);
      const after = extraAfter.get(keysym);
      if (after) { extraAfter.delete(keysym); applyActions(after); }
    },
    modifier(modifier) { flushShift(); applyActions(mods.tap(modifier)); },
    start() { client.sendKeyEvent(1, KEYSYM_WIN); client.sendKeyEvent(0, KEYSYM_WIN); },
  };

  return {
    softKeyboard, extraKeys, sendCtrlAltDel, applyInputMethod, focus, reset,
    flushShift, mods, applyActions,
    dispose() {
      keyboard.onkeydown = keyboard.onkeyup = null;
      detachClipboard();
      surface.removeEventListener("pointerdown", pointerFocus);
      surface.removeEventListener("focus", surfaceFocus);
      input.removeEventListener("blur", leave);
      surface.removeEventListener("blur", leave);
      window.removeEventListener("blur", reset);
      clearTimeout(clearTimer);
      document.removeEventListener("visibilitychange", visibility);
      softKeyboard?.dispose();
      mods.reset();
      setKeyboardOpen(false);
    },
  };
}
