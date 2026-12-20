import { requirePagePermission } from "@/lib/auth/page-guard";
import { getTicketDetail } from "@/lib/ticket/detail";
import { PageShell, PageHeader, PermissionDenied } from "@/components/page-shell";
import { TicketDetailClient } from "./ticket-detail-client";
import { notFound } from "next/navigation";
import { getServerLocale, t } from "@/lib/i18n/translations";

export const dynamic = "force-dynamic";

export default async function TicketDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<{ q?: string; usersPage?: string }> }) {
  const { id } = await params;
  // Back to this ticket after signing in again, not to the list.
  const session = await requirePagePermission("ticket:read", { redirectTo: `/tickets/${encodeURIComponent(id)}` });
  const locale = await getServerLocale();
  const detail = await getTicketDetail(id, session, await searchParams);
  if (detail.kind === "denied") return <PermissionDenied />;
  if (detail.kind === "missing") notFound();

  return (
    <PageShell width="narrow">
      {/* Only a ticket manager reassigns; a submitter or assignee follows the ticket and comments. */}
      <PageHeader eyebrow={t("ticketsDetail.eyebrow", locale)} title={detail.props.initial.title || t("ticketsDetail.title", locale)} description={t(detail.props.canManage ? "ticketsDetail.desc" : "ticketsDetail.descParticipant", locale)} className="mb-6" />
      <TicketDetailClient {...detail.props} />
    </PageShell>
  );
}
