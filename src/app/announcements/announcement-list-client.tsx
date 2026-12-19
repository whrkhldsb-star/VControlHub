"use client";

import { memo, useCallback, useState, useMemo } from "react";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useToast } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDate, formatDateTime } from "@/lib/datetime/format";
import { AnnouncementEditModal } from "./announcement-edit-modal";
import { Pencil, Plus, Trash2, Search } from "@/components/icons";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge, IconButton } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { PaginatedList } from "@/components/paginated-list";
import { EmptyState } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { announcementLevelLabel, announcementLevelTone } from "@/lib/announcement/level";
import { MarkdownText } from "@/components/markdown-text";

interface Announcement {
  id: string;
  title: string;
  body: string;
  level: string;
  pinned: boolean;
  published?: boolean;
  startsAt: string;
  expiresAt: string | null;
}

const levelLabel = announcementLevelLabel;

/** What a visitor sees right now: live, or why not. */
function visibilityState(a: Announcement, nowMs: number): "live" | "unpublished" | "scheduled" | "expired" {
  if (a.published === false) return "unpublished";
  if (new Date(a.startsAt).getTime() > nowMs) return "scheduled";
  if (a.expiresAt && new Date(a.expiresAt).getTime() <= nowMs) return "expired";
  return "live";
}

type AnnouncementCardProps = {
  announcement: Announcement;
  now: number;
  t: (k: string, vars?: Record<string, string | number>) => string;
  locale: string;
  canManage: boolean;
  onEdit: (a: Announcement) => void;
  onDelete: (a: Announcement) => void;
};

const AnnouncementCard = memo(function AnnouncementCard({ announcement: a, now, t, locale, canManage, onEdit, onDelete }: AnnouncementCardProps) {
  return (
    <div data-card className="group relative p-5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={announcementLevelTone(a.level)}>{levelLabel(t, a.level)}</StatusBadge>
          {a.pinned && <Badge tone="accent">{t("common.pinned")}</Badge>}
          {canManage && visibilityState(a, now) !== "live" && (
            <Badge tone="warning">{t(`announcementsPage.visibility.${visibilityState(a, now)}`)}</Badge>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-[var(--text-muted)] whitespace-nowrap">{formatDate(a.startsAt, locale as"zh" |"en")}</span>
          {canManage && (
            <div className="flex items-center gap-1 opacity-100 transition sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
              <IconButton label={t("announcementsPage.action.edit")} tone="accent" onClick={() => onEdit(a)} className="h-11 w-11">
                <Pencil size={14} />
              </IconButton>
              <IconButton label={t("announcementsPage.action.deleteAria", { title: a.title })} tone="danger" onClick={() => onDelete(a)} className="h-11 w-11">
                <Trash2 size={14} />
              </IconButton>
            </div>
          )}
        </div>
      </div>
      <h2 className="ui-title-section mt-2 break-words">{a.title}</h2>
      <MarkdownText source={a.body} className="mt-3" />
      {a.expiresAt && (
        <p className="mt-3 text-xs text-[var(--text-muted)]">{t("common.validUntil")} {formatDateTime(a.expiresAt, locale as"zh" |"en")}</p>
      )}
    </div>
  );
}, (prev, next) => prev.announcement === next.announcement && prev.now === next.now && prev.t === next.t && prev.locale === next.locale && prev.canManage === next.canManage && prev.onEdit === next.onEdit && prev.onDelete === next.onDelete);

export function AnnouncementList({
  items: initial,
  canManage,
  now: initialNow,
  onCreate,
}: {
  items: Announcement[];
  canManage: boolean;
  /** Server clock at render; the visibility badges are computed against it and it moves on each edit. */
  now?: number;
  /** Opens the form for a new announcement; offered when there is none yet. */
  onCreate?: () => void;
}) {
  const { t, locale } = useI18n();
  const { addToast } = useToast();
  const pageSize = canManage ? 200 : 50;
  const [items, setItems] = useState(() => initial.slice(0, pageSize));
  const [hasMore, setHasMore] = useState(initial.length > pageSize);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => initialNow ?? 0);
  const [editing, setEditing] = useState<Announcement | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Announcement | null>(null);
  const [search, setSearch] = useState("");
  const [levelFilter, setLevelFilter] = useState("ALL");

  const levels = useMemo(() => {
    const lvs = new Set(items.map((a) => a.level));
    return ["ALL", ...Array.from(lvs).sort()];
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return items
      .filter((a) => {
        if (levelFilter !=="ALL" && a.level !== levelFilter) return false;
        if (q && !a.title.toLowerCase().includes(q) && !a.body.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return new Date(b.startsAt).getTime() - new Date(a.startsAt).getTime();
      });
  }, [items, search, levelFilter]);

  const loadMore = async () => {
    setLoading(true);
    try {
      const data = await api.get<{ announcements: Announcement[]; hasMore: boolean }>(`/api/announcements?offset=${items.length}`);
      setItems(current => {
        const seen = new Set(current.map(row => row.id));
        return [...current, ...data.announcements.filter(row => !seen.has(row.id))];
      });
      setHasMore(data.hasMore);
      setNow(Date.now());
    } catch (error) {
      addToast("error", getErrorMessage(error, t("announcementsPage.loadFailed")));
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async () => {
    if (!pendingDelete) return;
    await api.delete(`/api/announcements?id=${encodeURIComponent(pendingDelete.id)}`);
    setItems((prev) => prev.filter((a) => a.id !== pendingDelete.id));
    setPendingDelete(null);
    addToast("success", t("announcementsPage.toast.deleted"));
  };

  const handleEdit = useCallback((a: Announcement) => setEditing(a), []);
  const handleDeleteClick = useCallback((a: Announcement) => setPendingDelete(a), []);

  const handleSaved = (updated: Announcement) => {
    setNow(Date.now());
    setItems((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
  };

  return (
    <>
      {/* Nothing to search or filter until there is an announcement. */}
      {items.length > 0 ? (
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1">
            <label
              htmlFor="announcements-search"
              className="ui-label mb-1 block"
            >
              {t("announcementsPage.search.label")}
            </label>
            <div className="relative">
              <Search size={14} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                id="announcements-search"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("announcementsPage.search.placeholder")}
                className={cn(UI_INPUT, "pl-9 pr-4")}
              />
            </div>
          </div>
          <div className="sm:w-44">
            <label htmlFor="announcements-level" className="ui-label mb-1 block">
              {t("announcementsPage.filter.label")}
            </label>
            <select
              id="announcements-level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              className={UI_INPUT}
            >
              {levels.map((l) => (
                <option key={l} value={l}>{l ==="ALL" ? t("announcementsPage.filter.all") : levelLabel(t, l)}</option>
              ))}
            </select>
          </div>
          <span className="shrink-0 text-xs text-[var(--text-muted)] sm:pb-2.5">{t(hasMore ? "announcementsPage.loadedMatches" : "announcementsPage.count", { count: filtered.length })}</span>
        </div>
      ) : null}

      <div>
        {items.length === 0 ? (
          <EmptyState
            variant="boxed"
            title={t("announcementsPage.empty")}
            text={t(canManage ? "announcementsPage.emptyHintManage" : "announcementsPage.emptyHint")}
            action={onCreate ? (
              <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={onCreate}>
                {t("announcementsPage.create.title")}
              </ActionButton>
            ) : undefined}
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            variant="boxed"
            title={t("announcementsPage.emptyFiltered")}
            text={t("announcementsPage.emptyFilteredHint")}
            action={
              <ActionButton size="sm" variant="secondary" onClick={() => { setSearch(""); setLevelFilter("ALL"); }}>
                {t("announcementsPage.clearFilters")}
              </ActionButton>
            }
          />
        ) : (
          <PaginatedList pageSize={20} resetKey={`${search}\u0000${levelFilter}`} className="grid gap-4">
            {filtered.map((a) => (
              <AnnouncementCard key={a.id} announcement={a} now={now} t={t} locale={locale} canManage={canManage} onEdit={handleEdit} onDelete={handleDeleteClick} />
            ))}
          </PaginatedList>
        )}
        {hasMore && <ActionButton className="mt-3" loading={loading} disabled={loading} onClick={() => void loadMore()}>
          {t("announcementsPage.loadMore")}
        </ActionButton>}
      </div>

      {editing && (
        <AnnouncementEditModal
          announcement={editing}
          onClose={() => setEditing(null)}
          onSaved={handleSaved}
        />
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("announcementsPage.delete.title")}
        description={pendingDelete ? t("announcementsPage.delete.confirm", { title: pendingDelete.title }) : ""}
        cancelLabel={t("announcementsPage.delete.cancel")}
        confirmLabel={t("announcementsPage.delete.confirmBtn")}
        busyLabel={t("announcementsPage.delete.deleting")}
        errorFallback={t("announcementsPage.toast.deleteFailed")}
        onCancel={() => setPendingDelete(null)}
        onConfirm={handleDelete}
        closeOnBackdrop={false}
      />
    </>
  );
}
