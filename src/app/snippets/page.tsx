import { requirePagePermission } from "@/lib/auth/page-guard";
import { requireSession } from "@/lib/auth/require-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { listSnippets, snippetViewer } from "@/lib/snippet/service";
import { canMutateSnippet, snippetCanManageAll } from "@/lib/snippet/permissions";
import { snippetOsDialectSchema } from "@/lib/snippet/schema";
import { PageShell } from "@/components/page-shell";
import { SnippetList } from "./snippet-list-client";
import { getServerLocale, t } from "@/lib/i18n/translations";

export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams?: Promise<{ osDialect?: string }> }) {
  const locale = await getServerLocale();
  const session = await requireSession("/snippets");
  const canManage = sessionHasPermission(session, "snippet:manage");
  const canRun = sessionHasPermission(session, "command:create") && sessionHasPermission(session, "server:read");
  if (!canRun && !canManage) await requirePagePermission("snippet:manage", { redirectTo: "/snippets" });
  const canReadTemplates = sessionHasPermission(session, "command:read");
  const dialect = snippetOsDialectSchema.safeParse((await searchParams)?.osDialect).data;
  const actor = { userId: session.userId, canManageAll: snippetCanManageAll(session) };
  // Edit and Delete only where the server would allow them: a shared snippet of another author is read-only here.
  const snippets = canManage
    ? (await listSnippets({ viewer: snippetViewer(session), osDialect: dialect })).map((row) => ({ ...row, canEdit: canMutateSnippet(row.createdBy, actor) }))
    : [];

  return (
    <PageShell>
      <SnippetList
        header={{ eyebrow: t("snippetsPage.eyebrow", locale), title: t("snippetsPage.pageTitle", locale), description: t("snippetsPage.pageDescription", locale) }}
        key={dialect ?? "ALL"} osDialect={dialect} snippets={snippets}
        canReadTemplates={canReadTemplates}
        canManage={canManage} canRun={canRun}
      />
    </PageShell>
  );
}
