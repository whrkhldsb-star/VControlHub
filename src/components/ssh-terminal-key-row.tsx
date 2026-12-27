"use client";

import { useCallback, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

import { ArrowDown, ArrowLeft, ArrowUp, Copy } from "@/components/icons";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

type RowKey = {
  id: string;
  label: ReactNode;
  /** The name a screen reader says when the label is a picture or a lone character. */
  aria?: string;
};

const CURSOR_FINAL = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" } as const;
type CursorKey = keyof typeof CURSOR_FINAL;

/**
 * The keys a phone's keyboard does not have, in the order thumbs want them: leave, complete, Ctrl and the two
 * interrupts first, then the arrows, then the characters a shell needs that a phone keeps on its second page.
 */
const ROW_KEYS: readonly RowKey[] = [
  { id: "esc", label: "Esc" },
  { id: "tab", label: "Tab" },
  { id: "ctrl", label: "Ctrl" },
  { id: "ctrl-c", label: "Ctrl+C" },
  { id: "ctrl-d", label: "Ctrl+D" },
  { id: "up", label: <ArrowUp size={16} aria-hidden />, aria: "sshTerminalModal.key.up" },
  { id: "down", label: <ArrowDown size={16} aria-hidden />, aria: "sshTerminalModal.key.down" },
  { id: "left", label: <ArrowLeft size={16} aria-hidden />, aria: "sshTerminalModal.key.left" },
  { id: "right", label: <ArrowLeft size={16} className="rotate-180" aria-hidden />, aria: "sshTerminalModal.key.right" },
  { id: "home", label: "Home" },
  { id: "end", label: "End" },
  { id: "delete", label: "Del" },
  { id: "page-up", label: "PgUp" },
  { id: "page-down", label: "PgDn" },
  { id: "|", label: "|", aria: "sshTerminalModal.key.pipe" },
  { id: "/", label: "/", aria: "sshTerminalModal.key.slash" },
  { id: "-", label: "-", aria: "sshTerminalModal.key.dash" },
  { id: "~", label: "~", aria: "sshTerminalModal.key.tilde" },
];

/** Ctrl with a character, as a desktop terminal sends it: a letter or one of @[\]^_ gives its control code. */
export function withCtrl(data: string): string {
  if (data.length !== 1) return data;
  const code = data.toUpperCase().charCodeAt(0);
  if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code - 0x40);
  switch (data) {
    case " ": return "\u0000";
    case "?": return "\u007f";
    // xterm's choices for the shifted and unshifted neighbours of the keys above.
    case "/": case "-": return "\u001f";
    case "~": return "\u001e";
    case "|": return "\u001c";
    default: return data;
  }
}

/**
 * What a key of the row sends. Cursor keys follow the program's cursor mode (vim and less ask for the application
 * form, as xterm itself does for a real arrow key); with Ctrl latched they carry the Ctrl modifier.
 */
export function rowKeyData(id: string, options: { ctrl: boolean; applicationCursor: boolean }): string {
  if (Object.hasOwn(CURSOR_FINAL, id)) {
    const final = CURSOR_FINAL[id as CursorKey];
    if (options.ctrl) return `\u001b[1;5${final}`;
    return options.applicationCursor ? `\u001bO${final}` : `\u001b[${final}`;
  }
  switch (id) {
    case "esc": return "\u001b";
    case "tab": return "\t";
    case "ctrl-c": return "\u0003";
    case "ctrl-d": return "\u0004";
    case "delete": return options.ctrl ? "\u001b[3;5~" : "\u001b[3~";
    case "page-up": return options.ctrl ? "\u001b[5;5~" : "\u001b[5~";
    case "page-down": return options.ctrl ? "\u001b[6;5~" : "\u001b[6~";
    default: return options.ctrl ? withCtrl(id) : id;
  }
}

/**
 * Ctrl as a phone keyboard lacks it: tapped, it stays on for the next key only, whether that key comes from the
 * row or from the phone's own keyboard (Ctrl, then R, searches the shell's history).
 */
export function useCtrlLatch() {
  const [latched, setLatched] = useState(false);
  const latchedRef = useRef(false);
  const set = useCallback((next: boolean) => {
    latchedRef.current = next;
    setLatched(next);
  }, []);
  /** Typed text on its way to the shell: the first key after Ctrl becomes its control code and Ctrl lets go. */
  const apply = useCallback((data: string) => {
    if (!latchedRef.current) return data;
    set(false);
    return withCtrl(data);
  }, [set]);
  const toggle = useCallback(() => set(!latchedRef.current), [set]);
  const take = useCallback(() => {
    const was = latchedRef.current;
    if (was) set(false);
    return was;
  }, [set]);
  return useMemo(() => ({ latched, apply, toggle, take }), [latched, apply, toggle, take]);
}

export type CtrlLatch = ReturnType<typeof useCtrlLatch>;

/**
 * The row of keys under the terminal on a touch screen. It scrolls sideways and stays above the on-screen keyboard
 * (the workbench follows the visible viewport). "Copy text" at its end shows the output as text a phone can select.
 */
export function SshTerminalKeyRow({ t, ctrl, onSend, applicationCursor, onShowText }: {
  t: TFn;
  ctrl: CtrlLatch;
  onSend: (data: string) => void;
  /** Read when a key is pressed: whether the program asked for application cursor keys. */
  applicationCursor: () => boolean;
  onShowText: () => void;
}) {
  // The press must not move the focus off the terminal: that would lower the keyboard on every tap. A tap still
  // clicks; a finger sliding the row sideways does not.
  const keepFocus = (event: ReactMouseEvent) => event.preventDefault();
  const press = (id: string) => {
    if (id === "ctrl") {
      ctrl.toggle();
      return;
    }
    onSend(rowKeyData(id, { ctrl: ctrl.take(), applicationCursor: applicationCursor() }));
  };
  return (
    <div className="flex shrink-0 items-center gap-1.5" data-testid="ssh-terminal-key-row">
      <div role="toolbar" aria-label={t("sshTerminalModal.keyRow")} className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto overscroll-x-contain pb-0.5 [scrollbar-width:none]">
        {ROW_KEYS.map((key) => (
          <button
            key={key.id}
            type="button"
            className="ui-kbd shrink-0"
            data-size="key"
            data-testid={`ssh-terminal-key-${key.id}`}
            aria-label={key.aria ? t(key.aria) : undefined}
            aria-pressed={key.id === "ctrl" ? ctrl.latched : undefined}
            onMouseDown={keepFocus}
            onClick={() => press(key.id)}
          >
            {key.label}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="ui-kbd shrink-0 gap-1.5"
        data-size="key"
        data-testid="ssh-terminal-show-text"
        onMouseDown={keepFocus}
        onClick={onShowText}
      >
        <Copy size={15} aria-hidden />
        {t("sshTerminalModal.showText")}
      </button>
    </div>
  );
}
