import { useCallback, useEffect, useRef, useState } from "react";

import type { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

export type KnowledgeBase = {
  id: string;
  name: string;
  description: string | null;
  documentCount: number;
  chunkCount: number;
  updatedAt: string;
  /** A disabled base keeps its documents and answers no search or chat question. */
  isActive?: boolean;
};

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

export function useKnowledgeLibrary({ run, setError }: ReturnType<typeof useAsyncAction>) {
  const { t } = useI18n();
  const [bases, setBases] = useState<KnowledgeBase[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  // The base shown now: a list loaded for another one (after an ingest or a
  // "load more" that answered once the user had switched) must not land here.
  const shownBaseRef = useRef(selectedId);
  useEffect(() => {
    shownBaseRef.current = selectedId;
  }, [selectedId]);
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  const [hasMoreDocuments, setHasMoreDocuments] = useState(false);
  const selectedBase = bases.find((base) => base.id === selectedId) ?? null;
  const [hits, setHits] = useState<Hit[]>([]);
  // The query and base the hits on screen answer; null before the first search or after switching bases.
  const [searchedQuery, setSearchedQuery] = useState<string | null>(null);
  const searchGenRef = useRef(0);

  const loadBases = useCallback(async (preferredId?: string) => {
    const data = await api.get<{ knowledgeBases: KnowledgeBase[] }>("/api/knowledge");
    const nextBases = data.knowledgeBases ?? [];
    setBases(nextBases);
    setSelectedId((current) => {
      if (preferredId && nextBases.some((base) => base.id === preferredId)) {
        return preferredId;
      }
      return current && nextBases.some((base) => base.id === current)
        ? current
        : (nextBases[0]?.id ?? "");
    });
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    if (!id) {
      setDocuments([]);
      setHasMoreDocuments(false);
      return;
    }
    const data = await api.get<{
      knowledgeBase: { documents: DocumentRow[]; documentsHasMore?: boolean };
    }>(`/api/knowledge/${encodeURIComponent(id)}`);
    if (shownBaseRef.current !== id) return;
    setDocuments(data.knowledgeBase?.documents ?? []);
    setHasMoreDocuments(Boolean(data.knowledgeBase?.documentsHasMore));
  }, []);

  const loadMoreDocuments = useCallback(async () => {
    if (!selectedId) return;
    try {
      const data = await api.get<{
        knowledgeBase: { documents: DocumentRow[]; documentsHasMore?: boolean };
      }>(`/api/knowledge/${encodeURIComponent(selectedId)}?offset=${documents.length}`);
      if (shownBaseRef.current !== selectedId) return;
      const next = data.knowledgeBase?.documents ?? [];
      setDocuments((current) => [...current, ...next.filter((doc) => !current.some((existing) => existing.id === doc.id))]);
      setHasMoreDocuments(Boolean(data.knowledgeBase?.documentsHasMore));
    } catch (e) {
      setError(getErrorMessage(e, t("knowledgePage.error")));
    }
  }, [documents.length, selectedId, setError, t]);

  // Bootstrap the list once, even when the locale changes during the request.
  const initialTranslate = useRef(t);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await api.get<{ knowledgeBases: KnowledgeBase[] }>("/api/knowledge");
        if (cancelled) return;
        setBases(data.knowledgeBases ?? []);
        if (data.knowledgeBases?.[0]) {
          setSelectedId((prev) => prev || data.knowledgeBases[0]!.id);
        }
      } catch (e) {
        if (!cancelled) setError(getErrorMessage(e, initialTranslate.current("knowledgePage.error")));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setError]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void (async () => {
      try {
        const data = await api.get<{
          knowledgeBase: { documents: DocumentRow[]; documentsHasMore?: boolean };
        }>(`/api/knowledge/${encodeURIComponent(selectedId)}`);
        if (!cancelled) {
          setDocuments(data.knowledgeBase?.documents ?? []);
          setHasMoreDocuments(Boolean(data.knowledgeBase?.documentsHasMore));
        }
      } catch (e) {
        if (!cancelled) setError(getErrorMessage(e, t("knowledgePage.error")));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, setError, t]);

  function clearBaseContent() {
    // Documents and search hits belong to the previous selection.
    searchGenRef.current += 1;
    setDocuments([]);
    setHasMoreDocuments(false);
    setHits([]);
    setSearchedQuery(null);
  }

  function selectBase(id: string) {
    if (id !== selectedId) clearBaseContent();
    setSelectedId(id);
  }

  function clearDeletedBase(target: KnowledgeBase) {
    // Only the open base's documents go: deleting another one emptied the
    // list on screen, and nothing loaded it again.
    if (target.id === selectedId) setDocuments([]);
    setHits((current) =>
      current.filter((hit) => hit.knowledgeBaseName !== target.name),
    );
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
