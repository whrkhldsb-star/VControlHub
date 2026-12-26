"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { DASHBOARD_WIDGET_IDS, type DashboardWidgetId, type UserPreferences } from "@/lib/settings/user-preferences";
import {
  mergeUserPreferencesCache,
  readUserPreferencesCache,
  USER_PREFERENCES_CHANGED_EVENT,
  writeUserPreferencesCache,
} from "@/lib/preferences/browser-cache";

import { DashboardCustomizeToolbar } from "./dashboard-customize-toolbar";
import { Notice } from "@/components/ui-primitives";
import { getErrorMessage } from "@/lib/http/error-message";

export type DashboardPreferences = Pick<UserPreferences, "dashboardWidgets">;

const defaultDashboardPreferences: DashboardPreferences = {
  dashboardWidgets: [...DASHBOARD_WIDGET_IDS],
};

/** Replace only slots the active role can edit. Other roles still see their previous layout. */
function mergeWidgetOrder(saved: DashboardWidgetId[], available: ReadonlySet<DashboardWidgetId>, visible: DashboardWidgetId[]) {
  const ordered = [...visible];
  const merged = saved.filter(id => !available.has(id) || visible.includes(id))
    .map(id => available.has(id) ? ordered.shift()! : id);
  return [...merged, ...ordered];
}

function moveWidget(order: DashboardWidgetId[] | null, id: DashboardWidgetId, destination: DashboardWidgetId | -1 | 1) {
  if (!order) return null;
  const from = order.indexOf(id);
  const to = typeof destination === "number" ? from + destination : order.indexOf(destination);
  if (from < 0 || to < 0 || to >= order.length || from === to) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

/** The same move as the toolbar buttons, by dragging a card onto another. */
function useWidgetDrag(enabled: boolean, move: (id: DashboardWidgetId, target: DashboardWidgetId) => void) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const root = gridRef.current;
    if (!enabled || !root) return;
    let source: DashboardWidgetId | null = null;
    const cleanups = Array.from(root.querySelectorAll<HTMLElement>("[data-dashboard-widget]"), widget => {
      const id = widget.dataset.dashboardWidget as DashboardWidgetId;
      const start = (event: DragEvent) => {
        if (!event.dataTransfer) return;
        source = id;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", id);
      };
      const over = (event: DragEvent) => {
        if (!source || !event.dataTransfer) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      };
      const drop = (event: DragEvent) => {
        if (!source) return;
        event.preventDefault();
        move(source, id);
        source = null;
      };
      const end = () => { source = null; };
      widget.draggable = true;
      widget.addEventListener("dragstart", start);
      widget.addEventListener("dragover", over);
      widget.addEventListener("drop", drop);
      widget.addEventListener("dragend", end);
      return () => {
        widget.removeAttribute("draggable");
        widget.removeEventListener("dragstart", start);
        widget.removeEventListener("dragover", over);
        widget.removeEventListener("drop", drop);
        widget.removeEventListener("dragend", end);
      };
    });
    return () => cleanups.forEach(cleanup => cleanup());
  }, [enabled, move]);
  return gridRef;
}

/**
 * Dashboard layout container.
 *
 * Responsibilities:
 *   - Load/save user widget order + visibility from localStorage and /api/preferences
 *   - Inject a CSS rule per hidden widget (`display:none` on its `data-dashboard-widget`)
 *   - Inject a CSS rule per visible widget setting `order: N` so the grid reflects
 *     the user's chosen sequence without re-mounting React subtrees
 *   - Render the layout editor (edit / reset / done; per widget: move up, move down, show or hide)
 *   - Wire native HTML5 drag-and-drop on widget containers in edit mode so the
 *     cards can also be reordered by dragging them with a mouse
 *
 * A click on a card belongs to the card. It used to open a "detail" dialog holding a DOM copy of the card —
 * also after selecting text in it — in which buttons did nothing and every id existed twice.
 *
 * State is local — no Redux / Zustand. The toolbar is "stateless" and only
 * emits intent (see DashboardCustomizeToolbar).
 */
export function DashboardPreferenceClient({
  children,
  // 系统设置里 admin 可关的拖拽重排总开关
  // 默认 true, 关闭后整个工具栏不再渲染 (用户看不到「编辑布局」入口)
  dragReorderEnabled = true,
  availableWidgets = DASHBOARD_WIDGET_IDS,
  approvalsOnly = false,
}: {
  children: React.ReactNode;
  dragReorderEnabled?: boolean;
  availableWidgets?: readonly DashboardWidgetId[];
  approvalsOnly?: boolean;
}) {
  const { t } = useI18n();
  const [preferences, setPreferences] = useState<DashboardPreferences>(defaultDashboardPreferences);
  const [draftOrder, setDraftOrder] = useState<DashboardWidgetId[] | null>(null);
  const [draftHidden, setDraftHidden] = useState<Set<DashboardWidgetId>>(new Set());
  const isEditing = draftOrder !== null;
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const { run, busyKey } = useAsyncAction();
  // Set once a layout is saved here: the initial read, if it answers later,
  // holds the layout from before and must not put it back (or into the cache).
  const layoutChangedRef = useRef(false);
  const availableSet = useMemo(() => new Set<DashboardWidgetId>(availableWidgets), [availableWidgets]);

  useEffect(() => {
    const onStorage = () => {
      const current = readUserPreferencesCache() ?? defaultDashboardPreferences;
      setPreferences({ dashboardWidgets: current.dashboardWidgets });
    };
    onStorage();
    window.addEventListener("storage", onStorage);
    window.addEventListener(USER_PREFERENCES_CHANGED_EVENT, onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(USER_PREFERENCES_CHANGED_EVENT, onStorage);
    };
  }, []);

  useApiResource({
    key: availableWidgets.length > 0 ? "/api/preferences" : null,
    fetcher: async (signal) => {
      const cached = readUserPreferencesCache();
      const data = await api.get<Partial<UserPreferences>>("/api/preferences", { signal });
      return { cached, data };
    },
    onSuccess: ({ cached, data }) => {
      if (layoutChangedRef.current || JSON.stringify(readUserPreferencesCache()) !== JSON.stringify(cached)) return;
      const next = writeUserPreferencesCache(data, { notify: false });
      setPreferences({ dashboardWidgets: next.dashboardWidgets });
    },
    onError: (error) => {
      if (!layoutChangedRef.current) setPreferenceError(getErrorMessage(error, t("dashboard.preferences-load-failed")));
    },
  });

  const visible = (draftOrder ?? preferences.dashboardWidgets)
    .filter(id => availableSet.has(id) && !draftHidden.has(id));
  const visibleStyle = availableWidgets.map(id => {
    const index = visible.indexOf(id);
    return `[data-dashboard-widget="${id}"]{${index < 0 ? "display:none" : "order:" + index}}`;
  }).join("\n");

  function handleEnterEdit() {
    const hidden = availableWidgets.filter(id => !visible.includes(id));
    setDraftOrder([...visible, ...hidden]);
    setDraftHidden(new Set(hidden));
  }

  async function handleExitEdit() {
    if (!draftOrder) return;
    const dashboardWidgets = mergeWidgetOrder(preferences.dashboardWidgets, availableSet, visible);
    layoutChangedRef.current = true;
    setPreferences({ dashboardWidgets });
    mergeUserPreferencesCache({ dashboardWidgets });
    setDraftOrder(null);
    setDraftHidden(new Set());
    setPreferenceError(null);
    await run("layout", () => api.put("/api/preferences", { dashboardWidgets }), {
      fallback: t("dashboard.preferences-save-failed"),
      onError: setPreferenceError,
    });
  }

  function handleReset() {
    setDraftOrder([...availableWidgets]);
    setDraftHidden(new Set());
  }

  function handleToggleVisibility(id: DashboardWidgetId) {
    setDraftHidden(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const handleMove = useCallback((id: DashboardWidgetId, target: DashboardWidgetId | -1 | 1) => {
    setDraftOrder(order => moveWidget(order, id, target));
  }, []);
  const gridRef = useWidgetDrag(isEditing && availableWidgets.length > 1, handleMove);

  if (availableWidgets.length === 0) return null;

  // CSS order keeps the cards mounted while the user rearranges them.
  return (
    <>
      <style>{visibleStyle}</style>
      {preferenceError ? <Notice tone="danger" onDismiss={() => setPreferenceError(null)} dismissLabel={t("common.close")} className="mb-4">{preferenceError}</Notice> : null}
      {/* 系统设置关闭拖拽时, 整个工具栏不再渲染 */}
      {dragReorderEnabled ? (
        <DashboardCustomizeToolbar
          isEditing={isEditing}
          saving={busyKey !== null}
          onEnterEdit={handleEnterEdit}
          onExitEdit={() => {
            void handleExitEdit();
          }}
          onReset={handleReset}
          order={draftOrder ?? availableWidgets}
          hiddenIds={draftHidden}
          approvalsOnly={approvalsOnly}
          onMove={handleMove}
          onToggleVisibility={handleToggleVisibility}
        />
      ) : null}
      <div
        ref={gridRef}
        className="grid grid-cols-1 gap-4"
        data-dashboard-edit={isEditing ? "true" : "false"}
      >
        {children}
      </div>
    </>
  );
}
