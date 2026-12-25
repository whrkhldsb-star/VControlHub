"use client";

import type { SnippetOsDialectValue } from "@/lib/snippet/schema";
import { SnippetModal, type SnippetFormValue } from "./snippet-modal";

export function CreateSnippetModal({ onClose, onCreated, defaultOsDialect }: {
  onClose: () => void;
  onCreated: (created: SnippetFormValue) => void;
  /** The system the list is filtered to: a new snippet starts out for it. */
  defaultOsDialect?: SnippetOsDialectValue;
}) {
  return <SnippetModal mode="create" defaultOsDialect={defaultOsDialect} onClose={onClose} onSaved={onCreated} />;
}
