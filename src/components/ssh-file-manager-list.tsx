"use client";

type TFunction = (key: string, vars?: Record<string, string | number>) => string;

import { useI18n } from "@/lib/i18n/use-locale";
import { isImeComposition } from "@/lib/ui/keyboard";
import type { DirEntry, UploadProgress } from "./ssh-file-manager-parts";
import { formatBytes } from "@/lib/format/bytes";
import { formatSshFileDate } from "./ssh-file-manager-parts";
import { ActionButton } from "@/components/action-button";
import { ArrowUp, Check, Download, File, Folder, LinkIcon, Pencil, Trash2, X } from "@/components/icons";

type UploadsProps = {
  uploads: UploadProgress[];
};

export function SshUploadProgressList({ uploads }: UploadsProps) {
  if (uploads.length === 0) return null;

  return (
    <div data-inset className="space-y-1 p-2">
      {uploads.map((u, i) => (
        <div key={i} className="flex items-center gap-2 text-xs">
          <span className={`min-w-16 shrink-0 truncate ${u.status ==="error" ?"text-[var(--danger)]" : u.status ==="done" ?"text-[var(--success)]" :"text-[var(--text-secondary)]"}`}>
            {u.fileName}
          </span>
          {u.status ==="uploading" && (
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-hover)]">
              <div className="h-full bg-[var(--color-action-bg)] transition-all" style={{ width: `${u.percent}%` }} />
            </div>
          )}
          {u.status ==="done" && <Check size={14} className="text-[var(--success)]" aria-hidden />}
          {u.status ==="error" && <span className="text-[var(--danger)] text-xs">{u.error}</span>}
        </div>
      ))}
    </div>
  );
}

type ListProps = {
  dragOver: boolean;
  entries: DirEntry[];
  error: string;
  loading: boolean;
  onDelete: (entry: DirEntry) => void;
  onDownload: (entry: DirEntry) => void;
  onDragLeave: (event: React.DragEvent) => void;
  onDragOver: (event: React.DragEvent) => void;
  onDrop: (event: React.DragEvent) => void;
  onNavigateInto: (dirName: string) => void;
  onGoUp?: () => void;
  onRename: () => void;
  renaming: boolean;
  renameTarget: string | null;
  renameValue: string;
  selectedEntry: string | null;
  setRenameTarget: (value: string | null) => void;
  setRenameValue: (value: string) => void;
  setSelectedEntry: (value: string | null) => void;
  t: TFunction;
};

export function SshFileList({
  dragOver,
  entries,
  error,
  loading,
  onDelete,
  onDownload,
  onDragLeave,
  onDragOver,
  onDrop,
  onNavigateInto,
  onGoUp,
  onRename,
  renaming,
  renameTarget,
  renameValue,
  selectedEntry,
  setRenameTarget,
  setRenameValue,
  setSelectedEntry,
  t,
}: ListProps) {
  const { locale } = useI18n();
  return (
    <div
      className={`flex-1 overflow-y-auto rounded-xl border p-2 transition ${
        dragOver ?"border-[var(--color-action-border)]/40 bg-[var(--color-action-bg)]/5" :"border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
      }`}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      style={{ minHeight:"200px" }}
    >
      {dragOver && <div className="flex h-full items-center justify-center text-sm text-[var(--color-action-text)]">{t("sshFileManager.dropHere")}</div>}
      {!dragOver && loading && <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">{t("sshFileManager.loading")}</div>}
      {!dragOver && !loading && entries.length === 0 && !error && (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-3 text-center text-xs text-[var(--text-muted)]">
          <p>{t("sshFileManager.empty")}</p>
          {onGoUp ? (
            <ActionButton size="sm" variant="secondary"
              onClick={onGoUp}
              data-testid="ssh-files-up-level"
              aria-label={t("sshFileManager.upLevelAria")}
              icon={<ArrowUp size={14} aria-hidden />}>
              {t("sshFileManager.upLevel")}
            </ActionButton>
          ) : null}
        </div>
      )}
      {!dragOver && !loading && entries.map((entry) => (
        <div
          key={entry.name}
          role="button"
          tabIndex={0}
          aria-pressed={selectedEntry === entry.name}
          data-ssh-file-entry={entry.name}
          data-ssh-file-kind={entry.isDirectory ? "directory" : entry.isSymlink ? "symlink" : "file"}
          className={`group flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition hover:bg-[var(--surface-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)] ${selectedEntry === entry.name ?"bg-[var(--surface-elevated)]" :""}`}
          onClick={() => setSelectedEntry(entry.name)}
          onDoubleClick={(e) => {
            // Editing text or activating a row action must not also open the entry.
            if ((e.target as Element).closest("button, input")) return;
            if (entry.isDirectory) onNavigateInto(entry.name);
            else onDownload(entry);
          }}
          onKeyDown={(e) => {
            // Only act when the row itself has focus — inline editor inputs and
            // row action buttons handle their own keys.
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter") {
              e.preventDefault();
              if (entry.isDirectory) onNavigateInto(entry.name);
              else onDownload(entry);
            } else if (e.key === " ") {
              e.preventDefault();
              setSelectedEntry(entry.name);
            }
          }}
        >
          <span className="shrink-0 text-[var(--text-muted)]" aria-hidden="true">{entry.isDirectory ? <Folder size={14} /> : entry.isSymlink ? <LinkIcon size={14} /> : <File size={14} />}</span>
          {renameTarget === entry.name ? (
            <RenameInlineEditor
              renameValue={renameValue}
              setRenameTarget={setRenameTarget}
              setRenameValue={setRenameValue}
              onRename={onRename}
              renaming={renaming}
              t={t}
            />
          ) : (
            <div className="min-w-0 flex-1">
              <span title={entry.name} className={`block truncate ${entry.isDirectory ?"text-[var(--text-primary)]" :"text-[var(--text-secondary)]"}`}>{entry.name}</span>
              <span className="block truncate text-xs text-[var(--text-muted)]">
                {[entry.isFile ? formatBytes(entry.size) : null, formatSshFileDate(entry.modifyTime, locale)].filter(Boolean).join(" · ")}
              </span>
            </div>
          )}
          {renameTarget !== entry.name && (
            <>
              {entry.isFile && <ActionButton type="button" variant="ghost" onClick={(e) => { e.stopPropagation(); onDownload(entry); }} size="sm" square className="shrink-0 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100" aria-label={t("sshFileManager.download")} title={t("sshFileManager.download")}><Download size={14} aria-hidden="true" /></ActionButton>}
              <ActionButton type="button" variant="ghost" onClick={(e) => { e.stopPropagation(); setRenameTarget(entry.name); setRenameValue(entry.name); }} size="sm" square className="shrink-0 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100" aria-label={t("sshFileManager.rename")} title={t("sshFileManager.rename")}><Pencil size={14} aria-hidden="true" /></ActionButton>
              <ActionButton type="button" variant="ghost" onClick={(e) => { e.stopPropagation(); onDelete(entry); }} size="sm" square className="shrink-0 text-[var(--danger)] opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100" aria-label={t("sshFileManager.delete")} title={t("sshFileManager.delete")}><Trash2 size={14} aria-hidden="true" /></ActionButton>
            </>
          )}
        </div>
      ))}
      {!dragOver && !loading && entries.length > 0 && <div className="mt-2 border-t border-[var(--border-subtle)] pt-1 text-center text-xs text-[var(--text-muted)]">{t("sshFileManager.dragHint")}</div>}
    </div>
  );
}

type RenameInlineEditorProps = Pick<ListProps,"onRename" |"renaming" |"setRenameTarget" |"setRenameValue" |"t"> & {
  renameValue: string;
};

function RenameInlineEditor({ onRename, renaming, renameValue, setRenameTarget, setRenameValue, t }: RenameInlineEditorProps) {
  return (
    <div className="flex flex-1 items-center gap-1">
      <input value={renameValue} aria-label={t("sshFileManager.rename")} onChange={(e) => setRenameValue(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposition(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            onRename();
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setRenameTarget(null);
            setRenameValue("");
          }
        }}
        autoCapitalize="none" autoCorrect="off" spellCheck={false}
        className="min-h-7 min-w-0 flex-1 rounded border border-[var(--color-action-border)]/30 bg-[var(--surface-hover)] px-2 text-xs text-[var(--text-primary)] outline-none" autoFocus onClick={(e) => e.stopPropagation()} />
      <ActionButton size="sm" square variant="outline" disabled={renaming} onClick={(e) => { e.stopPropagation(); onRename(); }} aria-label={t("sshFileManager.rename")} className="shrink-0"><Check size={14} aria-hidden /></ActionButton>
      <ActionButton size="sm" square variant="secondary" onClick={(e) => { e.stopPropagation(); setRenameTarget(null); setRenameValue(""); }} aria-label={t("common.cancel")} className="shrink-0"><X size={16} aria-hidden /></ActionButton>
    </div>
  );
}
