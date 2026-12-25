import type { Terminal } from "@xterm/xterm";
import { copyBySelection } from "@/lib/ui/clipboard";

type CopyCapableTerminal = Pick<Terminal, "textarea" | "hasSelection" | "getSelection">;

/** Copy only explicitly selected text. Keep selection, focus and terminal input unchanged. */
async function copySelection(term: CopyCapableTerminal, text: string): Promise<boolean> {
  // xterm's selection is virtual. Let the browser copy a real selection:
  // overriding the copy event with setData can write empty text on Windows WebKit.
  if (copyBySelection(text, term.textarea)) return true;
  try {
    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Share xterm's one key-handler slot with the IME installer. Returning false
 * only bypasses xterm; it does NOT prevent a browser's default copy/paste.
 *
 * Copy is explicit and cancels the default to avoid two competing writes.
 * Paste stays native: xterm's paste event normalizes newlines, adds bracketed
 * paste markers and emits onData (which still goes through our size guard).
 * Never combine an async readText/term.input with that native paste event.
 */
export function chainSshTerminalCopyPaste(
  term: CopyCapableTerminal,
  next: (event: KeyboardEvent) => boolean,
  onCopyResult?: (copied: boolean) => void,
): (event: KeyboardEvent) => boolean {
  return (event) => {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey === event.metaKey) return next(event);
    const key = event.key.toLowerCase();
    if (key === "v") return false; // Let the trusted browser paste event do all work.
    if (key !== "c") return next(event);

    // Bare Ctrl+C without a selection remains the shell's interrupt.
    // Ctrl+Shift+C / Cmd+C must never accidentally become an interrupt.
    if (!term.hasSelection() && !event.shiftKey && !event.metaKey) return next(event);
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "keydown" && !event.repeat && term.hasSelection()) {
      const text = term.getSelection();
      if (text) void copySelection(term, text).then((copied) => onCopyResult?.(copied));
    }
    return false;
  };
}
