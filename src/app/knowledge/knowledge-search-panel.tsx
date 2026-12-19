import { useState, type ReactNode } from "react";

import { ActionButton } from "@/components/action-button";
import { SurfacePanel } from "@/components/page-shell";
import { FormField } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { baseLabel, type KnowledgeLibrary } from "./use-knowledge-library";

export function KnowledgeSearchPanel({
  library,
  busy,
  notice,
  onSearch,
}: {
  library: Pick<KnowledgeLibrary, "selectedBase" | "hits" | "searchedQuery">;
  busy: string | null;
  notice: ReactNode;
  onSearch: (query: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const { selectedBase, hits, searchedQuery } = library;
  const [query, setQuery] = useState("");

  return (
    <SurfacePanel title={t("knowledgePage.searchTitle")} description={t("knowledgePage.searchDescription")}>
      {notice}
      <form
        role="search"
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (query.trim() && busy === null) void onSearch(query);
        }}
      >
        <FormField label={t("knowledgePage.queryLabel")} htmlFor="knowledge-query" className="min-w-[12rem] flex-1">
          <input
            id="knowledge-query"
            type="search"
            className={UI_INPUT}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("knowledgePage.queryPlaceholder")}
          />
        </FormField>
        <ActionButton type="submit" variant="outline" disabled={!query.trim() || busy !== null}>
          {busy === "search" ? t("knowledgePage.working") : t("knowledgePage.search")}
        </ActionButton>
      </form>
      {/* The dry run searches the base chosen above, or every base the account can see when none is. */}
      <p className="mt-2 text-xs text-[var(--text-muted)]">
        {selectedBase ? t("knowledgePage.searchScope", { name: baseLabel(selectedBase) }) : t("knowledgePage.searchScopeAll")}
      </p>
      {searchedQuery !== null ? (
        <p className="mt-3 text-xs text-[var(--text-muted)]" role="status">
          {hits.length > 0 ? t("knowledgePage.searchOk", { count: hits.length }) : t("knowledgePage.noHits")}
        </p>
      ) : null}
      <div className="mt-3 space-y-3">
        {hits.map((hit, idx) => (
          <article
            key={`${hit.documentTitle}-${hit.chunkIndex}-${idx}`}
            data-inset className="p-3 text-xs"
          >
            <div className="font-semibold text-[var(--text-primary)]">
              [{idx + 1}] {hit.knowledgeBaseName} / {hit.documentTitle}#{hit.chunkIndex}
              <span className="ml-2 text-xs font-normal text-[var(--text-muted)]">
                {t("knowledgePage.hitScore", { score: hit.score })}
              </span>
            </div>
            <pre className="mt-2 whitespace-pre-wrap font-sans text-[var(--text-secondary)]">
              {hit.content}
            </pre>
          </article>
        ))}
      </div>
    </SurfacePanel>
  );
}
