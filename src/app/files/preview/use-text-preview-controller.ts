"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

import { isAbortError } from "@/lib/errors/adapters";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import {
  buildLineDiff,
  getLangFromName,
} from "./syntax-highlighter";
import type { EditorFindState, PreviewMetaState, PreviewState } from "./text-preview-types";
import { INITIAL_EDITOR_FIND, INITIAL_PREVIEW_META } from "./text-preview-types";
import { countMatches, editorText } from "./text-preview-helpers";
import { getErrorMessage } from "@/lib/http/error-message";
import { loadTextPreview } from "./text-preview-load";
import { useTextEditorInput } from "./use-text-editor-input";
import { useTextPreviewSave } from "./use-text-preview-save";
import { useEditConflict, type DraftVersion } from "./use-edit-conflict";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

type TextPreviewOptions = {
  href: string;
  name?: string;
  initialLine?: number;
  fileEntryId?: string;
  editable?: boolean;
  driver?: string;
  nodeId?: string;
  relativePath?: string;
  serverId?: string;
  reloadUnit?: string;
  reloadKind?: "systemd" | "compose";
  t: TFn;
};

function usePreviewDocument(options: TextPreviewOptions) {
  const { href, name, fileEntryId, editable = false, nodeId, relativePath, t } = options;
  const sshBound = findStorageDriverCapabilities(options.driver)?.serverBinding === "ssh";
  const [state, setState] = useState<PreviewState>({ loading: true });
  const [sanitizeHighlight, setSanitizeHighlight] = useState<((html: string) => string) | null>(null);
  const [rendererFailed, setRendererFailed] = useState(false);
  const [loadVersion, resetForLoad] = useReducer((value: number) => value + 1, 0);
  const [replacing, setReplacing] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [jumpLine, setJumpLine] = useState(options.initialLine?.toString() ?? "");
  const [previewMeta, setPreviewMeta] = useState<PreviewMetaState>(INITIAL_PREVIEW_META);
  const [draft, setDraftState] = useState("");
  const [draftVersion, setDraftVersion] = useState<DraftVersion>({});
  const [editorFind, setEditorFind] = useState<EditorFindState>(INITIAL_EDITOR_FIND);
  // Every draft change recounts the open find bar's matches: the n/m
  // display used to go stale as soon as the user kept typing.
  const draftRevision = useRef(0);
  const setDraft = useCallback((next: string) => {
    draftRevision.current += 1;
    setDraftState(next);
    setPreviewMeta(current => current.saveStatus === "saving" || current.saveStatus === "reloading"
      ? current : { ...current, saveStatus: "idle", saveMessage: "" });
    setEditorFind((current) => {
      if (!current.open || !current.query) return current;
      const total = countMatches(next, current.query);
      return total === current.total ? current : { ...current, total, current: Math.min(current.current, Math.max(0, total - 1)) };
    });
  }, []);
  // The edit API refused the file (too large, or not editable text): it is shown read-only instead of not at all.
  const [editRefused, setEditRefused] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const didMountRef = useRef(false);
  const loadVersionRef = useRef(0);

  useEffect(() => {
    loadVersionRef.current = loadVersion;
  }, [loadVersion]);

  const { editMode, showDiffReview, saveStatus, saveMessage, reloadMessage } = previewMeta;
  const setEditMode = useCallback((next: boolean) => {
    setPreviewMeta((current) => ({ ...current, editMode: next }));
  }, []);
  const setShowDiffReview = useCallback((next: boolean) => {
    setPreviewMeta((current) => ({ ...current, showDiffReview: next }));
  }, []);
  const setSaveStatus = useCallback((next: PreviewMetaState["saveStatus"]) => {
    setPreviewMeta((current) => ({ ...current, saveStatus: next }));
  }, []);
  const setSaveMessage = useCallback((next: string) => {
    setPreviewMeta((current) => ({ ...current, saveMessage: next }));
  }, []);
  const setReloadMessage = useCallback((next: string) => {
    setPreviewMeta((current) => ({ ...current, reloadMessage: next }));
  }, []);

  const lang = useMemo(() => getLangFromName(name), [name]);
  const editRequested = editable && Boolean(fileEntryId);
  const canEdit = editRequested && !editRefused;
  const originalContent = state.loading ? "" : state.content ?? "";
  const currentContent = useMemo(() => editorText(originalContent), [originalContent]);
  // The line diff is only looked at in the review dialog; computing it on every
  // keystroke of a 20 000-line file froze the editor.
  const diffRows = useMemo(() => (showDiffReview ? buildLineDiff(currentContent, draft) : []), [currentContent, draft, showDiffReview]);
  const diffSummary = useMemo(
    () => ({
      added: diffRows.filter((row) => row.kind === "added").length,
      removed: diffRows.filter((row) => row.kind === "removed").length,
      changed: diffRows.filter((row) => row.kind === "changed").length,
    }),
    [diffRows],
  );

  useEffect(() => {
    let cancelled = false;
    // A page opened before a deploy asks for a chunk the new build no longer
    // has: without the catch it showed "loading" for ever.
    import("@/lib/sanitize/html-sanitizer").then(
      (m) => { if (!cancelled) setSanitizeHighlight(() => m.sanitizeHighlightHtml); },
      () => { if (!cancelled) setRendererFailed(true); },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    resetForLoad();
    setReplacing(false);
    setDraft("");
    setEditMode(false);
    setShowDiffReview(false);
    setSaveStatus("idle");
    setSaveMessage("");
    setEditRefused(false);
    setState({ loading: true });
  }, [href, fileEntryId, editRequested, setEditMode, setShowDiffReview, setSaveStatus, setSaveMessage, setDraft]);

  // Messages follow the current language without making the read depend on
  // it: with `t` among its dependencies a language switch reloaded the file
  // and replaced the unsaved draft with the saved text.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    const t = (key: string, vars?: Record<string, string | number>) => tRef.current(key, vars);
    let cancelled = false;
    // Abort obsolete reads: rapid file switching would otherwise keep the
    // previous href's SFTP read running server-side (the cancelled flag only
    // suppresses stale setState). Every sibling hook aborts properly — this
    // one was the outlier.
    const controller = new AbortController();
    void loadTextPreview({ href, fileEntryId, editRequested, sshBound, nodeId, relativePath, signal: controller.signal, t }).then(
      ({ content, truncated, draftVersion: nextDraftVersion, refused }) => {
        if (cancelled) return;
        setReplacing(false);
        if (refused) setEditMode(false);
        setEditRefused(refused);
        setState({ loading: false, content, error: null, truncated });
        setDraft(editorText(content));
        setDraftVersion(nextDraftVersion);
      },
      (err: unknown) => {
        if (cancelled || isAbortError(err)) return;
        const error = getErrorMessage(err, t("textPreview.error.loadFailed"));
        // A failed replacement leaves the original text, version and unsaved draft together.
        setReplacing(false);
        setState(current => current.loading ? { loading: false, content: null, error } : current);
        setSaveStatus("error");
        setSaveMessage(error);
      },
    );
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [href, fileEntryId, editRequested, sshBound, nodeId, relativePath, loadVersion, setDraft, setEditMode, setSaveStatus, setSaveMessage]);

  return {
    preview: {
      state: replacing ? { loading: true as const } : state,
      sanitizeHighlight, rendererFailed, searchQuery, setSearchQuery, jumpLine, setJumpLine, draft, setDraft,
      editorFind, setEditorFind, editMode, showDiffReview, saveStatus, saveMessage, reloadMessage,
      setEditMode, setShowDiffReview, setSaveStatus, setSaveMessage, lang, canEdit, editRefused, currentContent,
      diffRows, diffSummary, containerRef,
    },
    initialLine: !state.loading && sanitizeHighlight ? options.initialLine : undefined,
    setState, setReplacing, resetForLoad, loadVersionRef, draftVersion, setDraftVersion,
    draftRevision, setReloadMessage, originalContent, sshBound,
  };
}

export function useTextPreviewController(options: TextPreviewOptions) {
  const { href, name, fileEntryId, nodeId, relativePath, serverId, reloadUnit, reloadKind, t } = options;
  const {
    preview, initialLine, setState, setReplacing, resetForLoad, loadVersionRef, draftVersion, setDraftVersion,
    draftRevision, setReloadMessage, originalContent, sshBound,
  } = usePreviewDocument(options);
  const {
    draft, setDraft, jumpLine, editorFind, setEditorFind, canEdit, currentContent, saveStatus,
    editMode, setEditMode, setShowDiffReview, setSaveStatus, setSaveMessage,
  } = preview;

  const {
    lineRef, editorRef, gutterRef, editorFindInputRef,
    handleJumpToLine, handleEditorScroll, handleEditorKeyDown, updateEditorFindQuery, moveEditorFind, closeEditorFind,
  } = useTextEditorInput({
    draft, setDraft, jumpLine, editorFind, setEditorFind,
    onPreviewSave: canEdit && draft !== currentContent && saveStatus !== "saving" && saveStatus !== "reloading"
      ? () => setShowDiffReview(true) : undefined,
    initialLine,
  });

  const editConflict = useEditConflict({ href, fileEntryId, sshBound, nodeId, relativePath, name, draft, originalContent, t });
  const { closeConflict } = editConflict;
  const { handleSave, handleSaveAndReload, canReloadAfterSave, saveAgainst } = useTextPreviewSave({
    fileEntryId, sshBound, nodeId, relativePath, serverId, reloadUnit, reloadKind, editMode,
    draft, originalContent, draftVersion, setDraftVersion, setState, loadVersionRef, draftRevision,
    setEditMode, setShowDiffReview, setSaveStatus, setSaveMessage, setReloadMessage, onConflict: editConflict.openConflict, t,
  });
  // Reads the file again and puts its text, and the version a save compares against, in place of the draft.
  const loadTheirs = useCallback(() => {
    closeConflict();
    setReplacing(true);
    resetForLoad();
  }, [closeConflict, resetForLoad, setReplacing]);
  // Saves the draft over the version just compared with; one saved since is refused again, and asked about again.
  const theirs = editConflict.conflict?.theirs;
  const seenVersion = theirs?.status === "ready" ? theirs.version : null;
  const overwriteTheirs = useCallback(() => {
    if (!seenVersion) return;
    closeConflict();
    void saveAgainst(seenVersion);
  }, [closeConflict, saveAgainst, seenVersion]);

  const cancelEdit = useCallback(() => {
    setDraft(currentContent);
    setEditMode(false);
    setShowDiffReview(false);
    setSaveStatus("idle");
    setSaveMessage("");
    setReloadMessage("");
  }, [currentContent, setEditMode, setReloadMessage, setSaveMessage, setSaveStatus, setShowDiffReview, setDraft]);

  return {
    ...preview,
    lineRef,
    editorRef,
    gutterRef,
    editorFindInputRef,
    handleJumpToLine,
    handleEditorScroll,
    handleEditorKeyDown,
    updateEditorFindQuery,
    moveEditorFind,
    closeEditorFind,
    handleSave,
    handleSaveAndReload,
    canReloadAfterSave,
    cancelEdit,
    editConflict,
    loadTheirs,
    overwriteTheirs,
  };
}
