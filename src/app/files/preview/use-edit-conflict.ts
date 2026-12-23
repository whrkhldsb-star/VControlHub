"use client";

import { useCallback, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { containingFolderPath } from "../file-entry-utils";
import { buildLineDiff } from "./syntax-highlighter";
import { editorText, withFileLineEndings } from "./text-preview-helpers";
import { loadTextPreview, type LoadedText } from "./text-preview-load";
import type { DiffRow } from "./text-preview-types";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

/** The refusal a save gets when the file is no longer the version the editor read: somebody else saved in between. */
export function isEditConflict(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409 && error.code === "CONFLICT";
}

/**
 * The copy keeps the original's whole name and adds to its end, so a service that reads every `*.conf` or
 * `*.service` of the folder does not take the copy for a second configuration.
 */
export function suggestedCopyName(name: string) {
  return `${name}.mine`;
}

/** What a save compares against: the file as it was when it was read. */
export type DraftVersion = LoadedText["draftVersion"];
/** `version` is the version compared with, which a save over it states; null when the editor cannot take that file any more. */
export type TheirsState = { status: "idle" | "loading" } | { status: "ready"; rows: DiffRow[]; version: DraftVersion | null } | { status: "error"; error: string };
export type CopyState = { status: "idle" | "saving" } | { status: "saved"; path: string } | { status: "error"; error: string };
export type EditConflict = { message: string; theirs: TheirsState; copyName: string; copy: CopyState };

/**
 * What the editor offers when a save is refused because the file changed since it was read: the typed text stays,
 * and the person compares it with the file as it is now (and, having seen that, may save over it), saves it beside
 * the file under another name, or loads the other version (which the page asks about first while the text exists
 * nowhere else).
 */
export function useEditConflict({ href, fileEntryId, sshBound, nodeId, relativePath, name, draft, originalContent, t }: {
  href: string;
  fileEntryId?: string;
  sshBound: boolean;
  nodeId?: string;
  relativePath?: string;
  name?: string;
  draft: string;
  originalContent: string;
  t: TFn;
}) {
  const [conflict, setConflict] = useState<EditConflict | null>(null);
  // A comparison or copy still on its way when the dialog closes or opens again must not write into the new one.
  const generation = useRef(0);
  const reading = useRef<AbortController | null>(null);
  const fileName = name || relativePath?.split("/").pop() || "";

  const openConflict = useCallback((message: string) => {
    generation.current += 1;
    reading.current?.abort();
    setConflict({ message, theirs: { status: "idle" }, copyName: suggestedCopyName(fileName), copy: { status: "idle" } });
  }, [fileName]);

  const closeConflict = useCallback(() => {
    generation.current += 1;
    reading.current?.abort();
    setConflict(null);
  }, []);

  const update = useCallback((at: number, change: (current: EditConflict) => EditConflict) => {
    if (at !== generation.current) return;
    setConflict(current => (current ? change(current) : current));
  }, []);

  const compare = useCallback(async () => {
    const at = generation.current;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    update(at, current => ({ ...current, theirs: { status: "loading" } }));
    try {
      const loaded = await loadTextPreview({
        href, fileEntryId, editRequested: true, sshBound, nodeId, relativePath, signal: controller.signal, t,
      });
      update(at, current => ({ ...current, theirs: { status: "ready", rows: buildLineDiff(editorText(loaded.content), draft), version: loaded.refused ? null : loaded.draftVersion } }));
    } catch (error) {
      if (controller.signal.aborted) return;
      update(at, current => ({ ...current, theirs: { status: "error", error: getErrorMessage(error, t("textPreview.error.loadFailed")) } }));
    }
  }, [draft, fileEntryId, href, nodeId, relativePath, sshBound, t, update]);

  const setCopyName = useCallback((copyName: string) => {
    setConflict(current => (current ? { ...current, copyName, copy: { status: "idle" } } : current));
  }, []);

  const saveCopy = useCallback(async () => {
    const at = generation.current;
    const copyName = conflict?.copyName.trim() ?? "";
    const refusal = !copyName ? t("textPreview.conflict.copyNameMissing")
      : /[/\\]/.test(copyName) ? t("textPreview.conflict.copyNameSlash")
        : copyName === fileName ? t("textPreview.conflict.copyNameSame")
          : null;
    if (refusal || !nodeId || !relativePath) {
      update(at, current => ({ ...current, copy: { status: "error", error: refusal ?? t("textPreview.error.saveFailed") } }));
      return;
    }
    const folder = containingFolderPath(relativePath);
    const target = folder ? `${folder}/${copyName}` : copyName;
    update(at, current => ({ ...current, copy: { status: "saving" } }));
    try {
      const body = new FormData();
      body.set("storageNodeId", nodeId);
      body.set("relativePath", target);
      body.set("file", new File([withFileLineEndings(draft, originalContent)], copyName, { type: "text/plain" }));
      // A file of that name already there is refused, never replaced: the person picks another name.
      body.set("ifExists", "fail");
      const result = await api.post<{ relativePath?: string }>("/api/storage/local", body);
      update(at, current => ({ ...current, copy: { status: "saved", path: result.relativePath ?? target } }));
    } catch (error) {
      update(at, current => ({ ...current, copy: { status: "error", error: getErrorMessage(error, t("textPreview.error.saveFailed")) } }));
    }
  }, [conflict?.copyName, draft, fileName, nodeId, originalContent, relativePath, t, update]);

  return { conflict, openConflict, closeConflict, compare, setCopyName, saveCopy };
}
