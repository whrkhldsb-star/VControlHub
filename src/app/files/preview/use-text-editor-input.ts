"use client";

import { useCallback, useEffect, useRef, type Dispatch, type KeyboardEvent, type SetStateAction } from "react";

import type { EditorFindState } from "./text-preview-types";
import { INITIAL_EDITOR_FIND } from "./text-preview-types";
import { countMatches, TAB_INDENT } from "./text-preview-helpers";
import { isImeComposition } from "@/lib/ui/keyboard";

/** The editor's keys and scrolling: jump to a line, Tab indents, the find bar (Ctrl+F) and the gutter that follows. */
export function useTextEditorInput({ draft, setDraft, jumpLine, initialLine, editorFind, setEditorFind, onPreviewSave }: {
  draft: string;
  setDraft: (next: string) => void;
  jumpLine: string;
  initialLine?: number;
  editorFind: EditorFindState;
  onPreviewSave?: () => void;
  setEditorFind: Dispatch<SetStateAction<EditorFindState>>;
}) {
  const lineRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLPreElement>(null);
  const editorFindInputRef = useRef<HTMLInputElement>(null);

  const selectedLine = useRef<HTMLDivElement | null>(null);
  const showLine = useCallback((line: number, behavior: ScrollBehavior) => {
    const el = lineRef.current.get(line - 1);
    if (!el) return;
    selectedLine.current?.removeAttribute("aria-current");
    selectedLine.current?.classList.remove("bg-[var(--warning-bg)]");
    selectedLine.current = el;
    el.setAttribute("aria-current", "location");
    el.classList.add("bg-[var(--warning-bg)]");
    el.scrollIntoView({ behavior, block: "center" });
  }, []);

  useEffect(() => {
    if (initialLine) showLine(initialLine, "instant");
  }, [initialLine, showLine]);

  const handleJumpToLine = useCallback(() => showLine(Number(jumpLine), "smooth"), [jumpLine, showLine]);

  const handleEditorScroll = useCallback(() => {
    if (gutterRef.current && editorRef.current) {
      gutterRef.current.scrollTop = editorRef.current.scrollTop;
    }
  }, []);

  const applyTabIndent = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    const textarea = event.currentTarget;
    const { selectionStart, selectionEnd, value } = textarea;
    event.preventDefault();
    if (event.shiftKey) {
      const before = value.slice(0, selectionStart);
      const lineStart = before.lastIndexOf("\n") + 1;
      const endLineEnd = (() => {
        // Collapsed caret: unindent only the current line (not through EOF).
        const from = selectionStart === selectionEnd ? selectionStart : selectionEnd;
        const idx = value.indexOf("\n", from);
        return idx === -1 ? value.length : idx;
      })();
      const block = value.slice(lineStart, endLineEnd);
      const lines = block.split("\n");
      let removed = 0;
      const updated = lines.map((line) => {
        if (line.startsWith(TAB_INDENT)) {
          removed += TAB_INDENT.length;
          return line.slice(TAB_INDENT.length);
        }
        return line;
      });
      const newBlock = updated.join("\n");
      const newValue = value.slice(0, lineStart) + newBlock + value.slice(lineStart + block.length);
      const newSelectionStart = Math.max(lineStart, selectionStart - TAB_INDENT.length);
      const newSelectionEnd = Math.max(selectionStart, selectionEnd - removed);
      setDraft(newValue);
      requestAnimationFrame(() => {
        textarea.setSelectionRange(newSelectionStart, newSelectionEnd);
      });
    } else if (selectionStart === selectionEnd) {
      const newValue = value.slice(0, selectionStart) + TAB_INDENT + value.slice(selectionStart);
      setDraft(newValue);
      requestAnimationFrame(() => {
        textarea.setSelectionRange(selectionStart + TAB_INDENT.length, selectionStart + TAB_INDENT.length);
      });
    } else {
      const before = value.slice(0, selectionStart);
      const lineStart = before.lastIndexOf("\n") + 1;
      const endLineEnd = (() => {
        const idx = value.indexOf("\n", selectionEnd);
        return idx === -1 ? value.length : idx;
      })();
      const block = value.slice(lineStart, endLineEnd);
      const updated = block
        .split("\n")
        .map((line) => TAB_INDENT + line)
        .join("\n");
      const newValue = value.slice(0, lineStart) + updated + value.slice(endLineEnd);
      const newSelectionStart = selectionStart + TAB_INDENT.length;
      const newSelectionEnd = selectionEnd + (updated.length - block.length);
      setDraft(newValue);
      requestAnimationFrame(() => {
        textarea.setSelectionRange(newSelectionStart, newSelectionEnd);
      });
    }
  }, [setDraft]);

  const handleEditorKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      // While a candidate is being composed the keys belong to the input method: Tab moves between candidates and
      // Escape drops them.
      if (isImeComposition(event)) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (!event.repeat) onPreviewSave?.();
        return;
      }
      if (event.key === "Tab") {
        applyTabIndent(event);
        return;
      }
      if (event.key === "Escape" && editorFind.open) {
        event.preventDefault();
        setEditorFind(INITIAL_EDITOR_FIND);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (event.key === "f" || event.key === "F")) {
        event.preventDefault();
        setEditorFind((current) => {
          if (current.open) {
            editorFindInputRef.current?.focus();
            editorFindInputRef.current?.select();
            return current;
          }
          return { ...current, open: true };
        });
        requestAnimationFrame(() => {
          editorFindInputRef.current?.focus();
          editorFindInputRef.current?.select();
        });
      }
    },
    [applyTabIndent, editorFind.open, setEditorFind, onPreviewSave],
  );

  const updateEditorFindQuery = useCallback(
    (query: string) => {
      setEditorFind((current) => {
        const total = countMatches(draft, query);
        return { ...current, query, total, current: 0 };
      });
    },
    [draft, setEditorFind],
  );

  const moveEditorFind = useCallback(
    (direction: 1 | -1) => {
      setEditorFind((current) => {
        if (current.total === 0) return current;
        const next =
          current.current === 0
            ? direction === 1
              ? 1
              : current.total
            : ((current.current - 1 + direction + current.total) % current.total) + 1;
        const textarea = editorRef.current;
        if (textarea) {
          let scan = 0;
          let foundIdx = -1;
          let occurrence = 0;
          while (occurrence < next) {
            foundIdx = draft.indexOf(current.query, scan);
            if (foundIdx === -1) break;
            occurrence += 1;
            scan = foundIdx + current.query.length;
          }
          if (foundIdx >= 0) {
            textarea.focus();
            textarea.setSelectionRange(foundIdx, foundIdx + current.query.length);
          }
        }
        return { ...current, current: next };
      });
    },
    [draft, setEditorFind],
  );

  const closeEditorFind = useCallback(() => {
    setEditorFind(INITIAL_EDITOR_FIND);
    editorRef.current?.focus();
  }, [setEditorFind]);

  return {
    lineRef, editorRef, gutterRef, editorFindInputRef,
    handleJumpToLine, handleEditorScroll, handleEditorKeyDown, updateEditorFindQuery, moveEditorFind, closeEditorFind,
  };
}
