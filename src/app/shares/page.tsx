import { getServerLocale } from "@/lib/i18n/translations";
import { z } from "zod";
import { firstSearchParams } from "@/lib/http/first-search-param";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { listShareLinkPage, SHARE_LINK_STATUS_FILTERS, type ShareLinkStatusFilter } from "@/lib/share-link/service";
import { getStorageAccessCapabilities, getStorageAccessCapabilityKey, listStorageNodes } from "@/lib/storage";
import { PageShell, EmptyState, PageHeader, ListPanel, ListRow } from "@/components/page-shell";
import { t as translate, type TFn } from "@/lib/i18n/translations";
import { formatDateTime } from "@/lib/datetime/format";
import { StatusBadge } from "@/components/status-badge";
import { shareDownloadLimitReached } from "@/lib/share-link/download-accounting";
import { CreateShareForm } from "./create-share-form";
import { QuickShare } from "./quick-share";
import { ShareFilePicker } from "./share-file-picker";
import { ShareRowActions } from "./share-row-actions";
import { SharePurgeButton } from "./share-purge-button";
import { ShareAccessLogsButton } from "./share-access-logs";
import { ShareAccessReport } from "./share-access-report";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import { Pagination } from "@/components/pagination";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

export const dynamic = "force-dynamic";

type SharesSearchParams = { page?: string; status?: string; q?: string; requestId?: string };
const QUICK_SHARE_DIR = "QuickShare";

async function quickShareNodes(
  session: Awaited<ReturnType<typeof requirePagePermission>>,
  nodes: Awaited<ReturnType<typeof listStorageNodes>>,
) {
  const targets = nodes.map(node => ({ storageNodeId: node.id, relativePath: QUICK_SHARE_DIR }));
  const permissions = await getStorageAccessCapabilities({ session, targets });
  return nodes.flatMap((node, index) => {
    const access = permissions.get(getStorageAccessCapabilityKey(targets[index]!) ?? "");
    if (!access?.canRead || !access.canWrite || node.fileAgent?.writable === false) return [];
    const name = node.teamName ? `${node.teamName} · ${node.name}` : node.name;
    return [{ id: node.id, name, isDefault: node.isDefault, healthStatus: node.healthStatus }];
  });
}

/** The address of the list of shares without its page. */
function sharesHref(filters: SharesSearchParams) {
  const params = new URLSearchParams();
  if (filters.requestId) params.set("requestId", filters.requestId);
  if (filters.q) params.set("q", filters.q);
  if (filters.status) params.set("status", filters.status);
  const query = params.toString();
  return query ? `/shares?${query}` : "/shares";
}

export default async function SharesPage({ searchParams }: { searchParams?: Promise<SharesSearchParams> }) {
  const locale = await getServerLocale();
  const t: TFn = (key, vars) => translate(key, locale, vars);
  const session = await requirePagePermission("share:read", { redirectTo: "/shares" });
  const params = firstSearchParams(await searchParams);
  const status = SHARE_LINK_STATUS_FILTERS.includes(params.status as ShareLinkStatusFilter) ? (params.status as ShareLinkStatusFilter) : undefined;
  const q = params.q?.trim().slice(0, 200) || undefined;
  const requestId = z.uuid().safeParse(params.requestId).data;
  const requestedPage = /^\d+$/.test(params.page ?? "") ? Number(params.page) : 1;
  const canCreate = sessionHasPermission(session, "share:create") && sessionHasPermission(session, "storage:read");
  const [{ shares, total, page, pageSize }, nodes] = await Promise.all([
    listShareLinkPage(session, { status, q, requestId, page: Number.isSafeInteger(requestedPage) ? requestedPage : 1 }),
    canCreate ? listStorageNodes(session) : Promise.resolve([]),
  ]);
  const uploadNodes = nodes.length && sessionHasPermission(session, "storage:write") ? await quickShareNodes(session, nodes) : [];
  const canManage = sessionHasPermission(session, "share:manage");
  const now = new Date();

  return (
    <PageShell>
      {/* The intro names only what this account can do here: revoking and the access report need share:manage,
          the picker and form below need share:create. */}
      <PageHeader
        eyebrow={t("sharesPage.eyebrow")}
        title={t("shares.title")}
        description={t(canManage ? (canCreate ? "shares.desc" : "shares.descManage") : canCreate ? "shares.descCreate" : "shares.descReadOnly")}
      />
      {uploadNodes.length > 0 ? (
        <QuickShare key={JSON.stringify([session.userId, session.currentTeamId])} nodes={uploadNodes} directory={QUICK_SHARE_DIR} />
      ) : null}
      <ListPanel
        className="mb-5"
        title={t(requestId ? "sharesPage.receipt.title" : "shares.records")}
        count={total}
        actions={requestId ? <ButtonLink href="/shares" size="sm">{t("shares.clearFilters")}</ButtonLink>
          : canManage ? <SharePurgeButton key={session.currentTeamId ?? "all"} teamId={session.currentTeamId} /> : undefined}
      >
        {/* Every share stays reachable: filters run in the database, then pages. */}
        <form id="share-records" method="get" action="/shares" className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-3 sm:px-5">
          {requestId && <input type="hidden" name="requestId" value={requestId} />}
          <input
            type="search"
            name="q"
            defaultValue={q ?? ""}
            maxLength={200}
            placeholder={t("shares.filter.search")}
            aria-label={t("shares.filter.search")}
            className={cn(UI_INPUT, "h-9 min-w-0 flex-1 sm:max-w-xs")}
          />
          <select name="status" defaultValue={status ?? ""} aria-label={t("shares.filter.status")} className={cn(UI_INPUT, "h-9 w-auto")}>
            <option value="">{t("shares.filter.statusAll")}</option>
            <option value="active">{t("shares.status.active")}</option>
            <option value="exhausted">{t("shares.status.exhausted")}</option>
            <option value="expired">{t("shares.status.expired")}</option>
            <option value="revoked">{t("shares.status.revoked")}</option>
          </select>
          <ActionButton type="submit" variant="secondary">
            {t("shares.filter.apply")}
          </ActionButton>
        </form>
        {/* Under the filters, not in place of them: a search with no
            result took the search box away with the list. */}
        {shares.length === 0 && <EmptyState
          text={t(q || status ? "shares.filteredEmpty" : requestId ? "sharesPage.receipt.empty" : canCreate ? "shares.createBelow" : "shares.empty")}
          action={q || status ? <ButtonLink href={sharesHref({ requestId })} size="sm">{t("shares.clearFilters")}</ButtonLink> : undefined}
        />}
        {shares.map((s) => {
          const revoked = Boolean(s.revokedAt);
          const expired = Boolean(s.expiresAt && s.expiresAt <= now);
          const exhausted = shareDownloadLimitReached(s);
          const available = !revoked && !expired && !exhausted;
          return <ListRow key={s.id}>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <h3 className="ui-title-group truncate">
                  {s.name || s.path}
                </h3>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  {s.storageNode.name} · {s.path} · {s.permissionLevel === "preview"
                    ? t("shares.downloadDisabled")
                    : s.maxDownloads == null
                      ? t("shares.downloadUsageUnlimited", { count: s.accessCount })
                      : t("shares.downloadUsageLimited", { count: s.accessCount, max: s.maxDownloads })}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                <StatusBadge
                  size="md"
                  tone={revoked ? "neutral" : available ? "success" : "warning"}
                >
                  {revoked
                    ? t("shares.status.revoked")
                    : expired
                      ? t("shares.status.expired")
                      : exhausted ? t("shares.status.exhausted") : t("shares.status.active")}
                </StatusBadge>
                {available && (
                  <StatusBadge size="sm" tone={s.permissionLevel === "preview" ? "warning" : "accent"}>
                    {t(s.permissionLevel === "preview" ? "sharesPage.permissionLevel.preview" : "sharesPage.permissionLevel.download")}
                  </StatusBadge>
                )}
                <ShareAccessLogsButton shareId={s.id} />
                {canManage ? (
                  <ShareRowActions
                    id={s.id}
                    revoked={revoked}
                    expired={expired}
                    share={{
                      id: s.id,
                      name: s.name,
                      path: s.path,
                      expiresAt: s.expiresAt ? s.expiresAt.toISOString() : null,
                      maxDownloads: s.maxDownloads,
                      accessCount: s.accessCount,
                      permissionLevel: s.permissionLevel,
                      hasPassword: s.hasPassword,
                    }}
                  />
                ) : null}
              </div>
            </div>
            <p className="mt-2 text-xs text-[var(--text-muted)]">
              {t("shares.createdAt")}{t("common.colon")}{formatDateTime(s.createdAt, locale)} ·{" "}
              {t("shares.expiresAt")}{t("common.colon")}
              {s.expiresAt ? formatDateTime(s.expiresAt, locale) : t("shares.neverExpires")}
            </p>
          </ListRow>;
        })}
        <Pagination page={page} pageSize={pageSize} totalItems={total} pageHref={sharesHref({ status, q, requestId })} />
      </ListPanel>
      {canCreate ? (
        <div key={JSON.stringify(["create", session.userId, session.currentTeamId])} className="mb-5 space-y-4">
          <ShareFilePicker
            identity={{ expectedUserId: session.userId, expectedTeamId: session.currentTeamId }}
            nodes={nodes.map((n) => ({ id: n.id, name: n.name, driver: n.driver, isDefault: n.isDefault, healthStatus: n.healthStatus }))}
          />
          <CreateShareForm identity={{ expectedUserId: session.userId, expectedTeamId: session.currentTeamId }}
            nodes={nodes.map((n) => ({ id: n.id, name: `${n.name} · ${getStorageDriverLabel(t, n.driver)}` }))} />
        </div>
      ) : null}
      {canManage ? <ShareAccessReport /> : null}
    </PageShell>
  );
}
