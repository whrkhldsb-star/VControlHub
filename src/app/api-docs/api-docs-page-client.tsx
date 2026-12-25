"use client";

import { useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { EmptyState, PageShell, PageHeader, Toolbar } from "@/components/page-shell";
import { PageGuide } from "@/components/page-guide";
import { useGateRoute } from "@/lib/auth/use-gate-route";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { Badge, InlineLoading, Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
type OpenApiOperation = {
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: Array<{ name?: string; in?: string; description?: string; required?: boolean }>;
  requestBody?: unknown;
  responses?: Record<string, { description?: string }>;
};

type OpenApiSpec = {
  info?: { title?: string; description?: string; version?: string };
  tags?: Array<{ name: string; description?: string }>;
  paths?: Record<string, Record<string, OpenApiOperation>>;
};

type ApiEntry = {
  path: string;
  method: string;
  tag: string;
  operation: OpenApiOperation;
};

const methodStyles: Record<string, string> = {
  get: "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success)]",
  post: "border-[var(--color-action-border)]/25 bg-[var(--color-action-bg)]/10 text-[var(--text-secondary)]",
  put: "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning)]",
  patch: "border-[var(--accent-border)] bg-[var(--accent-bg)] text-[var(--accent)]",
  delete: "border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)]",
};

function groupEntries(spec: OpenApiSpec | null, untaggedLabel: string) {
  const entries: ApiEntry[] = [];
  for (const [apiPath, methods] of Object.entries(spec?.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!operation || typeof operation !== "object") continue;
      entries.push({
        path: `/api${apiPath}`,
        method,
        tag: operation.tags?.[0] ?? untaggedLabel,
        operation,
      });
    }
  }
  return entries;
}

export default function ApiDocsPage() {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const openApi = useApiResource<OpenApiSpec>({
    key: "openapi",
    fetcher: (signal) => api.get<OpenApiSpec>("/api/docs/openapi.json", { signal }),
    errorFallback: t("apiDocsPage.loadFailed"),
  });
  const { data: spec, error } = openApi;

  const entries = useMemo(() => groupEntries(spec, t("apiDocsPage.tag.untagged")), [spec, t]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter((entry) =>
      [entry.path, entry.method, entry.tag, entry.operation.summary, entry.operation.description]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [entries, query]);
  const grouped = useMemo(() => {
    const byTag = new Map<string, ApiEntry[]>();
    for (const entry of filtered) {
      const bucket = byTag.get(entry.tag) ?? [];
      bucket.push(entry);
      byTag.set(entry.tag, bucket);
    }
    return Array.from(byTag.entries());
  }, [filtered]);
  // The quick start links to token creation only for an account that may create one.
  const canCreateTokens = useGateRoute().can("api-token:manage");
  const tagDescriptions = useMemo(
    () => new Map((spec?.tags ?? []).map((tag) => [tag.name, tag.description ?? ""])),
    [spec],
  );

  return (
    <PageShell>
      <div className="space-y-6">
        <PageHeader
          eyebrow={t("apiDocsPage.eyebrow")}
          title={t("apiDocsPage.title")}
          description={spec?.info?.description ?? t("apiDocsPage.description")}
        >
          <ButtonLink
            href="/api/docs/openapi.json"
            external
            variant="secondary"
          >
            {t("apiDocsPage.openApiJsonLink")}
          </ButtonLink>
        </PageHeader>

        <PageGuide
          defaultOpen
          title={t("apiDocsPage.guide.title")}
          summary={t("apiDocsPage.guide.summary")}
          steps={[
            t(canCreateTokens ? "apiDocsPage.guide.step1" : "apiDocsPage.guide.requestAccess"),
            t("apiDocsPage.guide.step2"),
            t("apiDocsPage.guide.step3"),
          ]}
          links={canCreateTokens ? [{ href: "/api-tokens", label: t("apiDocsPage.guide.createToken") }] : undefined}
        />

        <Toolbar className="w-full">
          <label className="block min-w-0 flex-1">
            <span className="sr-only">{t("apiDocsPage.searchAria")}</span>
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("apiDocsPage.searchPlaceholder")}
              className={cn(UI_INPUT, "h-10 w-full text-sm")}
            />
          </label>
          <div className="px-2 text-sm text-[var(--text-muted)]">
            {spec
              ? t("apiDocsPage.summaryCount", { count: filtered.length, total: entries.length })
              : t("apiDocsPage.loadingInline")}
          </div>
        </Toolbar>

        {error ? (
          <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void openApi.reload() }}>
            {error}
          </Notice>
        ) : null}

        {!spec && !error ? (
          <div data-inset className="p-8">
            <InlineLoading label={t("apiDocsPage.loading")} />
          </div>
        ) : null}

        {spec && filtered.length === 0 && query.trim() ? (
          <EmptyState
            variant="boxed"
            title={t("apiDocsPage.noMatches")}
            text={t("apiDocsPage.noMatchesHint")}
            action={<ActionButton size="sm" variant="secondary" onClick={() => setQuery("")}>{t("apiDocsPage.clearSearch")}</ActionButton>}
          />
        ) : null}

        {grouped.map(([tag, tagEntries]) => (
          <section key={tag} data-card className="overflow-hidden !p-0">
            <div className="border-b border-[var(--border)] px-4 py-3 sm:px-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="ui-title-section">{tag}</h2>
                  {tagDescriptions.get(tag) ? (
                    <p className="mt-1 text-xs text-[var(--text-muted)]">{tagDescriptions.get(tag)}</p>
                  ) : null}
                </div>
                <Badge>
                  {t("apiDocsPage.tagCount", { count: tagEntries.length })}
                </Badge>
              </div>
            </div>
            <div className="divide-y divide-[var(--border-subtle)]">
              {tagEntries.map((entry) => (
                <article key={`${entry.method}-${entry.path}`} className="!rounded-none !border-0 !bg-transparent !p-0 !shadow-none hover:!transform-none">
                  <div className="px-4 py-4 sm:px-5">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-lg border px-2 py-1 font-mono text-xs font-semibold ${
                              methodStyles[entry.method] ??
                              "border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)]"
                            }`}
                          >
                            {entry.method.toUpperCase()}
                          </span>
                          <code className="break-all rounded-lg bg-[var(--surface-subtle)] px-2 py-1 font-mono text-sm text-[var(--color-action-text)]">
                            {entry.path}
                          </code>
                        </div>
                        <h3 className="ui-title-group mt-3">
                          {entry.operation.summary ?? t("apiDocsPage.tag.untagged")}
                        </h3>
                        {entry.operation.description ? (
                          <p className="mt-1 text-sm text-[var(--text-muted)]">{entry.operation.description}</p>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap gap-2 text-xs text-[var(--text-muted)] lg:justify-end">
                        {entry.operation.parameters?.length ? (
                          <span className="rounded-full bg-[var(--surface-hover)] px-2 py-1">
                            {t("apiDocsPage.paramCount", { count: entry.operation.parameters.length })}
                          </span>
                        ) : null}
                        {entry.operation.requestBody ? (
                          <span className="rounded-full bg-[var(--surface-hover)] px-2 py-1">
                            {t("apiDocsPage.label.requestBody")}
                          </span>
                        ) : null}
                        {entry.operation.responses ? (
                          <span className="rounded-full bg-[var(--surface-hover)] px-2 py-1">
                            {t("apiDocsPage.label.responses")} {Object.keys(entry.operation.responses).join("/")}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ))}
      </div>
    </PageShell>
  );
}
