"use client";

import { Fragment, useRef, useState } from "react";
import { EditorSnippetPicker } from "@/components/snippet-picker";
import { X } from "@/components/icons";

import { UI_INPUT } from "@/lib/ui/classes";
import { isImeComposition } from "@/lib/ui/keyboard";
import { cn } from "@/lib/ui/cn";
import { ActionButton } from "@/components/action-button";
import { QuickKeyBuilder } from "@/components/ssh-quick-key-builder";
import { DEFAULT_QUICK_KEY_PRESETS } from "@/components/ssh-quick-keys";
import { MAX_SSH_TERMINAL_FONT_SIZE, MIN_SSH_TERMINAL_FONT_SIZE } from "@/components/ssh-terminal-font-size";
import type { useTerminalShortcuts } from "@/components/ssh-terminal-shortcuts";
import type { SshTerminalOperatingSystem } from "@/components/ssh-terminal-types";

const QUICK_COMMANDS_BY_OS: Record<SshTerminalOperatingSystem, readonly string[]> = {
  LINUX: ["ls -la", "df -h", "free -m", "top -bn1 | head -20", "uptime", "whoami", "cat /etc/os-release", "ps aux --sort=-%mem | head -10"],
  // Shared commands work in cmd.exe and PowerShell; invoke cmd explicitly
  // for its built-in version command.
  WINDOWS: ["dir", "systeminfo", "tasklist", "ipconfig", "whoami", "hostname", "cmd /c ver", "netstat -ano"],
};

type TFn = (key: string, vars?: Record<string, string | number>) => string;

/** Long combos break after each "+" ("Ctrl+ / Shift+ / Enter"), never inside a key name. */
function renderQuickKeyLabel(label: string) {
  const parts = label.split("+");
  if (parts.length < 2 || parts.some((part) => part === "")) return label;
  return parts.map((part, index) => (
    <Fragment key={`${part}-${index}`}>
      {index > 0 ? <>+<wbr /></> : null}
      {part}
    </Fragment>
  ));
}

type SidePanelProps = {
  serverId: string;
  operatingSystem: SshTerminalOperatingSystem;
  connected: boolean;
  /** A touch screen: the key row under the terminal has the everyday keys and the text sheet. */
  touch: boolean;
  t: TFn;
  shortcuts: ReturnType<typeof useTerminalShortcuts>;
  sendCommand: (cmd: string) => boolean | void;
  sendKeys: (data: string) => void;
  /** Terminal font size in CSS pixels; the stepper stays within the allowed range. */
  fontSize: number;
  onFontSizeChange: (size: number) => void;
  /** Keep the shell on the proxy across a dropped connection so a reconnect resumes it. */
  keepAlive: boolean;
  /** The grace period the proxy announced, in minutes; null before the first connection. */
  keepAliveMinutes: number | null;
  onKeepAliveChange: (value: boolean) => void;
  /** Clear modes a crashed program left on (mouse reports, hidden cursor, alternate screen). */
  onResetTerminal: () => void;
};

function FavoriteCommands({ serverId, t, shortcuts, sendCommand }: Pick<SidePanelProps, "serverId" | "t" | "shortcuts" | "sendCommand">) {
  const { favoriteCommands, newFavorite, setNewFavorite, addFavorite, removeFavorite } = shortcuts;
  return (
    <section data-inset className="light:border-[var(--border)] light:bg-[var(--surface)] p-3">
      <h4 className="ui-title-caption mb-2">
        {t("sshTerminalModal.favoritesTitle")}
      </h4>
      <div className="mb-2 flex gap-1.5">
        <label htmlFor={`ssh-fav-${serverId}`} className="sr-only">
          {t("sshTerminalModal.favoritesLabel")}
        </label>
        <input
          id={`ssh-fav-${serverId}`}
          value={newFavorite}
          onChange={(e) => setNewFavorite(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposition(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              addFavorite();
            }
          }}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder={t("sshTerminalModal.favoritesPlaceholder")}
          className={cn(
            UI_INPUT,"min-h-11 min-w-0 flex-1 py-1 font-mono text-[13px] placeholder:text-[var(--text-muted)]/20",
          )}
        />
        <ActionButton variant="outline"
          onClick={addFavorite}
          aria-label={t("sshTerminalModal.favoritesAdd")}
          data-tone="accent" className="min-h-11 min-w-11 shrink-0 !px-2 !py-1 !text-[13px]"
        >
          +
        </ActionButton>
      </div>
      {favoriteCommands.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">
          {t("sshTerminalModal.favoritesEmpty")}
        </p>
      ) : (
        <div className="space-y-1">
          {favoriteCommands.map((cmd) => (
            <div key={cmd} className="group flex items-center gap-1">
              <ActionButton variant="ghost"
                onClick={() => sendCommand(cmd)} className="!min-h-11 !min-w-0 !flex-1 !truncate !rounded-lg !px-3 !py-1 !text-left !text-[12px] !font-mono"
                title={cmd}
              >
                {cmd}
              </ActionButton>
              <ActionButton variant="ghost"
                onClick={() => removeFavorite(cmd)}
                aria-label={t("sshTerminalModal.favoritesRemove", { cmd })} className="!min-h-11 !min-w-11 !shrink-0 !rounded-lg !px-1 !text-[12px] text-[var(--danger)] group-hover:opacity-100"
              >
                <X size={16} aria-hidden />
              </ActionButton>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function SshTerminalSidePanel({
  serverId,
  operatingSystem,
  connected,
  touch,
  t,
  shortcuts,
  sendCommand,
  sendKeys,
  fontSize,
  onFontSizeChange,
  keepAlive,
  keepAliveMinutes,
  onKeepAliveChange,
  onResetTerminal,
}: SidePanelProps) {
  const { commandHistory, clearCommandHistory, customQuickKeys, addQuickKeyPreset, resetQuickKeyPresets } = shortcuts;
  return (
    <div className="flex max-h-[50vh] w-full shrink-0 flex-col gap-3 overflow-y-auto lg:ml-3 lg:max-h-none lg:w-56">
      <TerminalDraft key={serverId} os={operatingSystem} connected={connected} t={t} send={sendCommand} />
      <FavoriteCommands serverId={serverId} t={t} shortcuts={shortcuts} sendCommand={sendCommand} />
      <section data-inset className="light:border-[var(--border)] light:bg-[var(--surface)] p-3">
        <h4 className="ui-title-caption mb-2">
          {t("sshTerminalModal.quickKeysTitle")}
        </h4>
        {/* Chips size to their label: a custom "Ctrl+Shift+Alt+Enter" grows and
            wraps to the next row instead of spilling over its neighbours the way
            a fixed four-column grid made it. */}
        <div className="flex flex-wrap gap-1">
          {/* The baseline (interrupt, line editing, arrows: what a phone keyboard cannot type) until the user customizes it. */}
          {(customQuickKeys ?? DEFAULT_QUICK_KEY_PRESETS).map((key) => (
            <ActionButton variant="ghost"
              key={key.label}
              onClick={() => sendKeys(key.data)} className="!min-h-11 min-w-0 flex-[1_0_calc(33.333%-0.1875rem)] !whitespace-normal break-words !rounded-lg !px-1 !py-1 !text-center !text-[12px] !leading-tight !font-mono text-[var(--text-muted)]"
              title={key.label}
            >
              {renderQuickKeyLabel(key.label)}
            </ActionButton>
          ))}
        </div>
        {customQuickKeys && (
          <p className="mt-1 text-[10px] text-[var(--text-muted)]/50 light:text-[var(--text-primary)]/50">
            {t("sshTerminalModal.quickKeysResetHint")}
            <button
              type="button"
              onClick={resetQuickKeyPresets}
              className="ml-1 underline underline-offset-2 hover:text-[var(--text-muted)]"
            >
              {t("sshTerminalModal.quickKeysReset")}
            </button>
          </p>
        )}
        <QuickKeyBuilder t={t} onAdd={addQuickKeyPreset} />
      </section>
      <section data-inset className="light:border-[var(--border)] light:bg-[var(--surface)] p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h4 className="ui-title-caption">
            {t("sshTerminalModal.historyTitle")}
          </h4>
          {commandHistory.length > 0 && (
            <button
              type="button"
              onClick={clearCommandHistory}
              className="text-[11px] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text-secondary)]"
            >
              {t("sshTerminalModal.historyClear")}
            </button>
          )}
        </div>
        {commandHistory.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            {t("sshTerminalModal.historyEmpty")}
          </p>
        ) : (
          <div className="max-h-[200px] space-y-1 overflow-y-auto">
            {commandHistory.map((cmd, i) => (
              <ActionButton variant="ghost"
                key={`${cmd}-${i}`}
                onClick={() => sendCommand(cmd)} className="!min-h-11 !block !w-full !truncate !rounded-lg !px-3 !py-1 !text-left !text-[12px] !font-mono"
                title={cmd}
              >
                {cmd}
              </ActionButton>
            ))}
          </div>
        )}
      </section>
      <section data-inset className="light:border-[var(--border)] light:bg-[var(--surface)] p-3">
        <h4 className="ui-title-caption mb-2">
          {t("sshTerminalModal.quickCommandsTitle")}
        </h4>
        <div className="space-y-1">
          {QUICK_COMMANDS_BY_OS[operatingSystem].map((cmd) => (
            <ActionButton variant="ghost"
              key={cmd}
              onClick={() => sendCommand(cmd)} className="!min-h-11 !block !w-full !truncate !rounded-lg !px-3 !py-1 !text-left !text-[12px] !font-mono text-[var(--text-muted)]"
              title={cmd}
            >
              {cmd}
            </ActionButton>
          ))}
        </div>
      </section>
      <section data-inset className="light:border-[var(--border)] light:bg-[var(--surface)] p-3">
        <h4 className="ui-title-caption mb-2">
          {t("sshTerminalModal.fontSizeTitle")}
        </h4>
        <div className="flex items-center gap-1.5">
          <ActionButton variant="outline"
            onClick={() => onFontSizeChange(fontSize - 1)}
            disabled={fontSize <= MIN_SSH_TERMINAL_FONT_SIZE}
            aria-label={t("sshTerminalModal.fontSizeDecrease")}
            data-tone="accent" className="min-h-11 min-w-11 shrink-0 !px-2 !py-1 !text-[13px]"
          >
            A−
          </ActionButton>
          <output className="min-w-0 flex-1 text-center font-mono text-[13px] tabular-nums text-[var(--text-secondary)]" aria-live="polite">
            {fontSize} px
          </output>
          <ActionButton variant="outline"
            onClick={() => onFontSizeChange(fontSize + 1)}
            disabled={fontSize >= MAX_SSH_TERMINAL_FONT_SIZE}
            aria-label={t("sshTerminalModal.fontSizeIncrease")}
            data-tone="accent" className="min-h-11 min-w-11 shrink-0 !px-2 !py-1 !text-[13px]"
          >
            A+
          </ActionButton>
        </div>
      </section>
      <section data-inset className="light:border-[var(--border)] light:bg-[var(--surface)] p-3">
        <h4 className="ui-title-caption mb-2">
          {t("sshTerminalModal.keepAliveTitle")}
        </h4>
        <label className="flex min-h-11 cursor-pointer items-start gap-2 text-[13px] text-[var(--text-secondary)]">
          <input
            type="checkbox"
            checked={keepAlive}
            onChange={(event) => onKeepAliveChange(event.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
          />
          <span>
            <span className="block text-[var(--text-primary)]">{t("sshTerminalModal.keepAliveLabel")}</span>
            <span className="mt-0.5 block text-xs leading-5 text-[var(--text-muted)]">
              {t("sshTerminalModal.keepAliveHint", { minutes: keepAliveMinutes ?? 10 })}
            </span>
          </span>
        </label>
      </section>
      <section data-inset className="light:border-[var(--border)] light:bg-[var(--surface)] p-3">
        <h4 className="ui-title-caption mb-2">
          {t("sshTerminalModal.terminalStateTitle")}
        </h4>
        <ActionButton variant="outline" onClick={onResetTerminal} data-tone="accent" className="min-h-11 w-full !text-[13px]">
          {t("sshTerminalModal.resetTerminal")}
        </ActionButton>
        <p className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{t("sshTerminalModal.resetTerminalHint")}</p>
        {/* Selecting with Shift or Ctrl+C needs a keyboard and a mouse; a touch screen takes text from the sheet. */}
        <p className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{t(touch ? "sshTerminalModal.copyHintTouch" : "sshTerminalModal.copyHint")}</p>
      </section>
    </div>
  );
}

function TerminalDraft({ os, connected, t, send }: { os: SshTerminalOperatingSystem; connected: boolean; t: TFn; send: (value: string) => boolean | void }) {
  const editor = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  const submit = () => {
    if (!connected || !draft.trim()) return;
    if (send(draft) !== false) setDraft("");
  };
  return <details data-inset className="space-y-2 p-3">
    <summary className="cursor-pointer text-sm font-medium">{t("snippetsPage.draft.title")}</summary>
    <label className="ui-label grid gap-1">{t("snippetsPage.draft.review")}<textarea ref={editor} className={`${UI_INPUT} font-mono`} rows={4} maxLength={10000} value={draft}
      onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.ctrlKey && e.key === "Enter" && !isImeComposition(e)) { e.preventDefault(); e.stopPropagation(); submit(); } }} /></label>
    <EditorSnippetPicker mode="immediate" osHint={os} editor={editor} onChange={setDraft} />
    <ActionButton disabled={!connected || !draft.trim()} onClick={submit}>{t("snippetsPage.draft.send")}</ActionButton>
  </details>;
}
