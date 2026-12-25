"use client";

import type { Terminal } from "@xterm/xterm";
import { useState } from "react";

import { ActionButton } from "@/components/action-button";
import { Copy } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { copyText } from "@/lib/ui/clipboard";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

/** How much of the output the sheet shows: enough for a long command's output, small enough for a phone. */
export const TERMINAL_TEXT_LINES = 2000;

type BufferTerminal = Pick<Terminal, "buffer">;

/**
 * The screen and the scrollback above it as plain text: the last `maxLines` rows, a row the terminal wrapped
 * joined back into its line, blank rows at the end left out. A full-screen program (vim, less) shows its screen.
 */
export function readTerminalText(term: BufferTerminal, maxLines = TERMINAL_TEXT_LINES): string {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let y = Math.max(0, buffer.length - maxLines); y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    // A row that continues on the next one keeps its trailing spaces: they are part of the line.
    const text = line.translateToString(!buffer.getLine(y + 1)?.isWrapped);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines.join("\n");
}

/**
 * The terminal's text where a phone can take it: xterm draws on a canvas, so a long press selects nothing there.
 * Here the phone's own selection works, and "Copy everything" stands on top.
 */
export function SshTerminalTextSheet({ t, text, onClose }: { t: TFn; text: string | null; onClose: () => void }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const close = () => {
    setCopy("idle");
    onClose();
  };
  return (
    <Dialog
      open={text !== null}
      onClose={close}
      title={t("sshTerminalModal.textTitle")}
      description={t("sshTerminalModal.textDescription", { count: TERMINAL_TEXT_LINES })}
      placement="sheet"
      size="xl"
      panelProps={{ "data-testid": "ssh-terminal-text-sheet" }}
      headerActions={(
        <ActionButton
          size="sm"
          variant="primary"
          icon={<Copy size={15} aria-hidden />}
          disabled={!text}
          onClick={async () => setCopy(text && await copyText(text) ? "copied" : "failed")}
        >
          {t(copy === "copied" ? "sshTerminalModal.textCopied" : "sshTerminalModal.copyAll")}
        </ActionButton>
      )}
    >
      {copy === "failed" && <p role="alert" className="mb-2 text-sm text-[var(--danger)]">{t("sshTerminalModal.textCopyFailed")}</p>}
      {text ? (
        <pre className="select-text whitespace-pre-wrap break-all font-mono text-xs leading-5 text-[var(--text-primary)]" data-testid="ssh-terminal-text">{text}</pre>
      ) : (
        <p className="text-sm text-[var(--text-muted)]">{t("sshTerminalModal.textEmpty")}</p>
      )}
    </Dialog>
  );
}
