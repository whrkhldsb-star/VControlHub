import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { getPendingActionPage } from "@/lib/ai/hosted-service";
import {
  getCommandRequestForViewer,
  listCommandRequestPage,
  type CommandRequestListFilter,
} from "@/lib/command/service";
import { getApprovalPolicySettings } from "@/lib/command/approval-policy-settings";
import { mayCancelCommandRequest, mayReviewCommandRequest } from "@/lib/command/review-scope";
import { COMMAND_ORIGIN_FILTERS, type CommandOriginFilter } from "@/lib/command/filed-through";
import { firstSearchParam } from "@/lib/http/first-search-param";
import { aiConversationHref } from "@/lib/ui/deep-links";
import { BatchReviewToolbar } from "./batch-review-toolbar";
import { PageShell, PageHeader, EmptyState, ListPanel } from "@/components/page-shell";
import { ButtonLink } from "@/components/action-button";
import { TabNav } from "@/components/ui-primitives";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { PaginatedList } from "@/components/paginated-list";
import { Disclosure } from "@/components/ui/disclosure";
import { Notice } from "@/components/ui-primitives";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { OperationLiveRefresh } from "@/components/command/operation-live-refresh";
import { OriginChip } from "./request-badges";
import { ACTIVE_REQUEST_STATUSES, RequestCard, type RequestCardViewer } from "./request-card";

export const dynamic = "force-dynamic";

/** The views of the page, each a server filter of GET /api/commands (`?tab=` here, `?filter=` there). */
type RequestTab = Exclude<CommandRequestListFilter, "all">;
const REQUEST_TABS: readonly RequestTab[] = ["waiting_on_me", "my_submissions", "open", "history"];


function parseTab(value: string | undefined): RequestTab | null {
  const normalized = value === "all_open" ? "open" : value;
  return REQUEST_TABS.find((tab) => tab === normalized) ?? null;
}

/** The origin chips (`?origin=`), in the order the task centre offers them too. */
function parseOrigin(value: string | undefined): CommandOriginFilter | null {
  return COMMAND_ORIGIN_FILTERS.find((origin) => origin === value) ?? null;
}

type SearchParams = {
  after?: string | string[];
  requestId?: string | string[];
  tab?: string | string[];
  origin?: string | string[];
};

// Sort: actionable statuses first (PENDING_APPROVAL → APPROVED/RUNNING → terminal),
// then newest first within each bucket.
const STATUS_RANK: Record<string, number> = {
  PENDING_APPROVAL: 0,
  APPROVED: 1,
  RUNNING: 1,
  CANCELLING: 1,
  COMPLETED: 2,
  FAILED: 2,
  CANCELLED: 3,
  REJECTED: 3,
};

function requestNavigation(params: SearchParams | undefined, requestedId: string | undefined, canApprove: boolean) {
  // Approvers land on what waits for them; everyone else on what they submitted. "Waiting on me" is never
  // empty-by-construction: it is offered only to approvers.
  const tabs = canApprove ? REQUEST_TABS : REQUEST_TABS.filter((tab) => tab !== "waiting_on_me");
  const defaultTab: RequestTab = canApprove ? "waiting_on_me" : "my_submissions";
  const requestedTab = parseTab(firstSearchParam(params?.tab));
  const tab: RequestTab = requestedTab && tabs.includes(requestedTab) ? requestedTab : defaultTab;
  const origin = parseOrigin(firstSearchParam(params?.origin));
  const cursor = firstSearchParam(params?.after) || undefined;

  /** This page with one thing changed; the tab, the origin and a deep-linked request are kept otherwise. */
  const pageUrl = (next: { tab?: RequestTab; origin?: CommandOriginFilter | null; after?: string | null; requestId?: string | null }) => {
    const query = new URLSearchParams();
    const nextTab = next.tab ?? tab;
    if (nextTab !== defaultTab) query.set("tab", nextTab);
    const nextOrigin = next.origin === undefined ? origin : next.origin;
    if (nextOrigin) query.set("origin", nextOrigin);
    if (next.after) query.set("after", next.after);
    const nextRequest = next.requestId === undefined ? requestedId : next.requestId;
    if (nextRequest) query.set("requestId", nextRequest);
    return query.size ? `/requests?${query.toString()}` : "/requests";
  };
  return { tabs, tab, origin, cursor, pageUrl };
}

export default async function RequestsPage({ searchParams }: { searchParams?: Promise<SearchParams> }) {
  const params = await searchParams;
  const rawRequestId = firstSearchParam(params?.requestId)?.trim();
  const requestedId = rawRequestId && rawRequestId.length <= 64 ? rawRequestId : undefined;
  const session = await requirePagePermission("command:read", {
    redirectTo: requestedId ? `/requests?requestId=${encodeURIComponent(requestedId)}` : "/requests",
  });
  const canApprove = sessionHasPermission(session, "command:approve");
  const canReadServers = sessionHasPermission(session, "server:read");
  const canReadTemplates = sessionHasPermission(session, "command:read");
  const canReadAudit = sessionHasPermission(session, "audit:read");
  const canCreateCommands = sessionHasPermission(session, "command:create");
  // Where the approval policy is set: named on a card that waits because of it, for those who can change it.
  const canManagePolicy = isGlobalTeamManager(session);
  const mayCancel = (request: { status: string; requester: { id: string } }) =>
    mayCancelCommandRequest(session, { status: request.status, requesterId: request.requester.id });
  const locale = await getServerLocale();
  const { tabs, tab, origin, cursor, pageUrl } = requestNavigation(params, requestedId, canApprove);

  const canChatAi = sessionHasPermission(session, "ai:chat");
  const [{ requests, nextCursor, pendingCount }, aiPending, focusedRequest, policies] = await Promise.all([
    listCommandRequestPage(session, cursor, 20, { filter: tab, ...(origin ? { origin } : {}) }),
    // Only to count the requester's unconfirmed proposals: they are confirmed in their conversation, not here.
    canChatAi ? getPendingActionPage(session).catch(() => null) : Promise.resolve(null),
    requestedId ? getCommandRequestForViewer(session, requestedId) : Promise.resolve(null),
    getApprovalPolicySettings(),
  ]);
  const awaitsThisReviewer = (request: { status: string; runInitiatorId: string | null; requester: { id: string } }) =>
    request.status === "PENDING_APPROVAL" &&
    mayReviewCommandRequest(session, request.requester.id, request.runInitiatorId, policies.commandSelfReview);
  const pendingHostedActionCount = aiPending?.total ?? 0;
  const latestProposal = aiPending?.actions[0] ?? null;

  const sortedRequests = [...requests].sort((a, b) => {
    const rankA = STATUS_RANK[a.status] ?? 99;
    const rankB = STATUS_RANK[b.status] ?? 99;
    if (rankA !== rankB) return rankA - rankB;
    // newest first within same rank — use request createdAt as tiebreaker
    const aTime = new Date(a.createdAt as unknown as string).getTime() || 0;
    const bTime = new Date(b.createdAt as unknown as string).getTime() || 0;
    return bTime - aTime;
  });

  // The queue holds what still needs a decision or is in flight; finished
  // requests move to a folded history so they do not bury the next approval.
  const visibleListRequests = focusedRequest
    ? sortedRequests.filter((r) => r.id !== focusedRequest.id)
    : sortedRequests;
  const activeRequests = visibleListRequests.filter((r) => ACTIVE_REQUEST_STATUSES.has(r.status));
  const handledRequests = visibleListRequests.filter((r) => !ACTIVE_REQUEST_STATUSES.has(r.status));
  const viewer: RequestCardViewer = {
    locale, userId: session.userId, canApprove, canManagePolicy, canReadServers, canCreateCommands, canReadAudit, requestedId,
    mayCancel, awaitsThisReviewer,
  };

  // A request that takes its own acknowledgement is reviewed on its card, never in a batch.
  const batchRequests = activeRequests.filter(awaitsThisReviewer).filter((r) => !r.requiresCriticalAck).map(request => ({
    id: request.id, title: localizeRequestTitle(request.title, (key, vars) => t(key, locale, vars)), riskLevel: request.riskLevel,
    targets: request.targets.map(({ server }) => server ? `${server.name} · ${server.host}:${server.port}` : null),
  }));
  const listEmpty = visibleListRequests.length === 0 && !focusedRequest;

  return (
    <PageShell>
      {/* An approved request moves to running and then to its result while the page is open. */}
      <OperationLiveRefresh active={activeRequests.length > 0 || Boolean(focusedRequest && ACTIVE_REQUEST_STATUSES.has(focusedRequest.status))} />
      <PageHeader
      eyebrow={t("requestsPage.eyebrow", locale)}
      title={t("requestsPage.title", locale)}
      description={t(canApprove ? "requestsPage.desc" : canCreateCommands ? "requestsPage.descSubmitter" : "requestsPage.descReadOnly", locale)}
    />
      {/* The requester's unconfirmed AI proposals are confirmed in the conversation that made them: a pointer,
          not a second set of cards that approved the same actions out of their context. */}
      {pendingHostedActionCount > 0 ? (
        <Notice tone="warning" title={t("requestsPage.aiBanner.title", locale)} className="mb-5" data-ai-proposals-banner={pendingHostedActionCount}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{t("requestsPage.aiBanner.body", locale, { count: pendingHostedActionCount })}</span>
            <ButtonLink
              href={latestProposal?.conversationId ? aiConversationHref(latestProposal.conversationId, latestProposal.id) : "/ai"}
              size="xs"
              variant="secondary"
            >
              {t("requestsPage.aiBanner.open", locale)}
            </ButtonLink>
          </div>
        </Notice>
      ) : null}

      <div className="space-y-6">
        {requestedId ? (
          <section aria-label={t("requestsPage.focused.title", locale)}>
            {focusedRequest ? (
              <ListPanel
                title={t("requestsPage.focused.title", locale)}
                actions={
                  <ButtonLink href={pageUrl({ requestId: null, after: null })} size="sm" variant="secondary">
                    {t("requestsPage.focused.viewAll", locale)}
                  </ButtonLink>
                }
                bodyClassName="bg-transparent p-3"
              >
                <RequestCard request={focusedRequest} viewer={viewer} />
              </ListPanel>
            ) : (
              <Notice
                tone="info"
                title={t("requestsPage.focused.title", locale)}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span>{t("requestsPage.focused.notFound", locale)}</span>
                  <ButtonLink href={pageUrl({ requestId: null, after: null })} size="xs" variant="secondary">
                    {t("requestsPage.focused.viewAll", locale)}
                  </ButtonLink>
                </div>
              </Notice>
            )}
          </section>
        ) : null}

        <section aria-label={t("requestsPage.cmd.title", locale)} data-request-tab={tab}>
          <TabNav
            ariaLabel={t("requestsPage.tabs.aria", locale)}
            className="mb-3"
            items={tabs.map((id) => ({
              href: pageUrl({ tab: id, after: null }),
              label: t(`requestsPage.tabs.${id}`, locale),
              active: id === tab,
              ...(id === "waiting_on_me" && pendingCount > 0 ? { badge: pendingCount } : {}),
            }))}
          />
          <nav aria-label={t("requestsPage.originFilter.aria", locale)} data-origin-filter className="mb-4 flex flex-wrap gap-1.5">
            <OriginChip href={pageUrl({ origin: null, after: null })} selected={origin === null} id="ALL">
              {t("requestsPage.originFilter.all", locale)}
            </OriginChip>
            {COMMAND_ORIGIN_FILTERS.map((id) => (
              <OriginChip key={id} href={pageUrl({ origin: id, after: null })} selected={origin === id} id={id}>
                {t(`requestsPage.originFilter.${id}`, locale)}
              </OriginChip>
            ))}
          </nav>
          <ListPanel
            title={t("requestsPage.cmd.title", locale)}
            description={t(`requestsPage.tabs.desc.${tab}`, locale)}
            count={visibleListRequests.length}
            bodyClassName={visibleListRequests.length === 0 ? undefined : "!divide-y-0 space-y-0 bg-transparent p-0 sm:p-3"}
          >
            <BatchReviewToolbar requests={batchRequests}>
              {activeRequests.map((request) => <RequestCard key={request.id} request={request} viewer={viewer} />)}
            </BatchReviewToolbar>
            {listEmpty ? (
              origin ? (
                <EmptyState text={t("requestsPage.tabs.emptyFiltered", locale)} />
              ) : (
                /* Where requests come from is said by what this account can do: someone who cannot submit a command
                   is told what it can look up and who makes the records appear, not sent to start one. */
                <EmptyState
                  title={t(`requestsPage.tabs.empty.${tab}`, locale)}
                  text={tab === "my_submissions" || tab === "open" ? t(canCreateCommands ? "requestsPage.cmd.emptyHint" : "requestsPage.cmd.emptyHintReadOnly", locale) : undefined}
                  action={(tab === "my_submissions" || tab === "open") && canCreateCommands && (canReadServers || canReadTemplates) ? (
                    <div className="flex flex-wrap justify-center gap-2">
                      {canReadServers ? (
                        <ButtonLink href="/servers" size="sm" variant="secondary">
                          {t("requestsPage.cmd.openServers", locale)}
                        </ButtonLink>
                      ) : null}
                      {canReadTemplates ? (
                        <ButtonLink href="/templates" size="sm" variant="secondary">
                          {t("requestsPage.cmd.openTemplates", locale)}
                        </ButtonLink>
                      ) : null}
                    </div>
                  ) : undefined}
                />
              )
            ) : activeRequests.length === 0 && tab !== "history" && visibleListRequests.length > 0
              ? <EmptyState text={t("requestsPage.cmd.noActive", locale)} /> : null}
            {handledRequests.length > 0 ? (
              tab === "history" ? (
                <PaginatedList pageSize={20}>{handledRequests.map((request) => <RequestCard key={request.id} request={request} viewer={viewer} />)}</PaginatedList>
              ) : (
                <Disclosure variant="inset" title={t("requestsPage.cmd.history", locale)} count={handledRequests.length}>
                  <PaginatedList pageSize={20}>{handledRequests.map((request) => <RequestCard key={request.id} request={request} viewer={viewer} />)}</PaginatedList>
                </Disclosure>
              )
            ) : null}
            {(cursor || nextCursor) && <nav className="flex gap-2 p-3" aria-label={t("common.pagination.label", locale)}>
              {cursor && <ButtonLink href={pageUrl({ after: null })} size="sm" variant="secondary">{t("common.pagination.firstPage", locale)}</ButtonLink>}
              {nextCursor && <ButtonLink href={pageUrl({ after: nextCursor })} size="sm" variant="secondary">{t("common.pagination.next", locale)}</ButtonLink>}
            </nav>}
          </ListPanel>
        </section>
      </div>
    </PageShell>
  );
}
