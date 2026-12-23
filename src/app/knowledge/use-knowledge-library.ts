import { useCallback, useEffect, useRef, useState } from "react";

import { useApiResource } from "@/lib/hooks/use-api-resource";
import type { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

export type KnowledgeBase = {
  id: string;
  name: string;
  team?: { id: string; name: string };
  description: string | null;
  documentCount: number;
  chunkCount: number;
  updatedAt: string;
  /** A disabled base keeps its documents and answers no search or chat question. */
  isActive?: boolean;
};

export function baseLabel(base: KnowledgeBase) {
  return base.team ? `${base.team.name} · ${base.name}` : base.name;
}

export type DocumentRow = {
  id: string;
  title: string;
  sourceType: string;
  status: string;
  chunkCount: number;
  updatedAt: string;
  errorMessage?: string | null;
};

type Hit = {
  knowledgeBaseName: string;
  documentTitle: string;
  chunkIndex: number;
  score: number;
  content: string;
};

type DocumentPage = { documents: DocumentRow[]; hasMore: boolean };

const NO_BASES: KnowledgeBase[] = [];
const NO_DOCUMENTS: DocumentRow[] = [];

async function readDocuments(baseId: string, offset: number, signal?: AbortSignal): Promise<DocumentPage> {
  const data = await api.get<{
    knowledgeBase: { documents: DocumentRow[]; documentsHasMore?: boolean };
  }>(`/api/knowledge/${encodeURIComponent(baseId)}${offset ? `?offset=${offset}` : ""}`, { signal });
  return { documents: data.knowledgeBase?.documents ?? [], hasMore: Boolean(data.knowledgeBase?.documentsHasMore) };
}

/**
 * A base named on purpose (the one just created) wins; otherwise the choice stays while it exists, else the first
 * enabled one: a disabled base takes no documents and answers no search, so opening on it showed only its notice.
 */
function pickBase(bases: KnowledgeBase[], current: string, preferred?: string): string {
  if (preferred && bases.some((base) => base.id === preferred)) return preferred;
  if (current && bases.some((base) => base.id === current)) return current;
  return (bases.find((base) => base.isActive !== false) ?? bases[0])?.id ?? "";
}

export function useKnowledgeLibrary({ run, setError }: ReturnType<typeof useAsyncAction>) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string>("");
  // The base shown now: a list loaded for another one (a "load more" that
  // answered once the user had switched) must not land here.
  const shownBaseRef = useRef(selectedId);
  useEffect(() => {
    shownBaseRef.current = selectedId;
  }, [selectedId]);
  // Asked for by the action that reads the list again: the base it just created.
  const preferredBaseRef = useRef<string | undefined>(undefined);
  const reportLoadFailure = (cause: unknown) => setError(getErrorMessage(cause, t("knowledgePage.error")));
  // Each list loads once per base: the translator settling after the first paint asked for it all again.
  const baseList = useApiResource<KnowledgeBase[]>({
    key: "knowledge-bases",
    fetcher: async (signal) => (await api.get<{ knowledgeBases: KnowledgeBase[] }>("/api/knowledge", { signal })).knowledgeBases ?? [],
    onSuccess: (next) => {
      const preferred = preferredBaseRef.current;
      preferredBaseRef.current = undefined;
      setSelectedId((current) => pickBase(next, current, preferred));
    },
    onError: reportLoadFailure,
  });
  const bases = baseList.data ?? NO_BASES;
  const documentPage = useApiResource<DocumentPage>({
    key: selectedId || null,
    fetcher: (signal) => readDocuments(selectedId, 0, signal),
    onError: reportLoadFailure,
  });
  const documents = documentPage.data?.documents ?? NO_DOCUMENTS;
  const hasMoreDocuments = documentPage.data?.hasMore ?? false;
  const selectedBase = bases.find((base) => base.id === selectedId) ?? null;
  const [hits, setHits] = useState<Hit[]>([]);
  // The query and base the hits on screen answer; null before the first search or after switching bases.
  const [searchedQuery, setSearchedQuery] = useState<string | null>(null);
  const searchGenRef = useRef(0);

  const { reload: reloadBases } = baseList;
  const loadBases = useCallback(async (preferredId?: string) => {
    preferredBaseRef.current = preferredId;
    await reloadBases();
  }, [reloadBases]);
  const loadDetail = documentPage.reload;
  const setDocumentPage = documentPage.setData;

  const loadMoreDocuments = useCallback(async () => {
    if (!selectedId) return;
    try {
      const next = await readDocuments(selectedId, documents.length);
      if (shownBaseRef.current !== selectedId) return;
      setDocumentPage((current) => ({
        documents: [...(current?.documents ?? []), ...next.documents.filter((doc) => !current?.documents.some((existing) => existing.id === doc.id))],
        hasMore: next.hasMore,
      }));
    } catch (e) {
      setError(getErrorMessage(e, t("knowledgePage.error")));
    }
  }, [documents.length, selectedId, setDocumentPage, setError, t]);

  function clearBaseContent() {
    // Documents and search hits belong to the previous selection.
    searchGenRef.current += 1;
    setDocumentPage(null);
    setHits([]);
    setSearchedQuery(null);
  }

  function selectBase(id: string) {
    if (id !== selectedId) clearBaseContent();
    setSelectedId(id);
  }

  function clearDeletedBase(target: KnowledgeBase) {
    if (target.id === selectedId) clearBaseContent();
  }

  async function search(query: string, onError: (message: string) => void) {
    const searchGen = ++searchGenRef.current;
    const targetBaseId = selectedId;
    const trimmedQuery = query.trim();
    await run("search", async () => {
      const data = await api.post<{ hits: Hit[] }>("/api/knowledge", {
        action: "search",
        query,
        knowledgeBaseId: targetBaseId || undefined,
        limit: 5,
      });
      if (searchGen !== searchGenRef.current || shownBaseRef.current !== targetBaseId) return;
      setHits(data.hits ?? []);
      setSearchedQuery(trimmedQuery);
    }, { fallback: t("knowledgePage.error"), onError });
  }

  return {
    bases, selectedId, selectedBase, selectBase, loadBases, clearBaseContent, clearDeletedBase,
    documents, hasMoreDocuments, loadMoreDocuments, loadDetail,
    hits, searchedQuery, search,
  };
}

export type KnowledgeLibrary = ReturnType<typeof useKnowledgeLibrary>;
