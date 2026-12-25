"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { DASHBOARD_WIDGET_IDS, normalizeUserPreferences, type DashboardWidgetId, type UserPreferences } from "@/lib/settings/user-preferences";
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
}: {
  children: React.ReactNode;
  dragReorderEnabled?: boolean;
}) {
  const { t } = useI18n();
  const [preferences, setPreferences] = useState<DashboardPreferences>(defaultDashboardPreferences);
  const [isEditing, setIsEditing] = useState(false);
  const [draftOrder, setDraftOrder] = useState<DashboardWidgetId[] | null>(null);
  const [draftHidden, setDraftHidden] = useState<Set<DashboardWidgetId> | null>(null);
  const [dragId, setDragId] = useState<DashboardWidgetId | null>(null);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  // Set once a layout is saved here: the initial read, if it answers later,
  // holds the layout from before and must not put it back (or into the cache).
  const layoutChangedRef = useRef(false);

  // Load preferences from localStorage and /api/preferences on mount.
  useEffect(() => {
    let active = true;

    const loadPreferences = (value: unknown) => {
      const nextPreferences = normalizeUserPreferences(value);
      if (active) {
        setPreferences({ dashboardWidgets: nextPreferences.dashboardWidgets });
      }
    };

    const cachedPreferences = readUserPreferencesCache();
    if (cachedPreferences) loadPreferences(cachedPreferences);

    api.get<Partial<UserPreferences>>("/api/preferences")
      .then((data) => {
        if (!active || layoutChangedRef.current || JSON.stringify(readUserPreferencesCache()) !== JSON.stringify(cachedPreferences)) return;
        const nextPreferences = normalizeUserPreferences(data);
        writeUserPreferencesCache(nextPreferences, { notify: false });
        loadPreferences(nextPreferences);
      })
      .catch((error) => {
        if (active) setPreferenceError(getErrorMessage(error, t("dashboard.preferences-load-failed")));
      });

    const onStorage = () => {
      loadPreferences(readUserPreferencesCache());
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(USER_PREFERENCES_CHANGED_EVENT, onStorage);

    return () => {
      active = false;
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(USER_PREFERENCES_CHANGED_EVENT, onStorage);
    };
  // Initial preference hydration runs once; locale changes do not require a
  // second network load, and any later action uses the current translator.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const effectiveHidden = useMemo(() => {
    if (draftHidden) return draftHidden;
    // All visible = none hidden. We model "hidden" as a separate set on top of order.
    return new Set<DashboardWidgetId>();
  }, [draftHidden]);

  const hiddenWidgetIds = useMemo(() => {
    const visible = new Set(preferences.dashboardWidgets);
    return DASHBOARD_WIDGET_IDS.filter((id): id is DashboardWidgetId => !visible.has(id));
  }, [preferences.dashboardWidgets]);

  const visibleStyle = useMemo(() => {
    // Two layers of CSS injection:
    //   1. View mode: hide widgets missing from persisted dashboardWidgets
    //   2. Edit mode: draft order + draftHidden is the sole source of truth
    //      (must not also apply preference-hidden CSS, or previously-hidden
    //      widgets can never be re-shown without a full reset)
    const lines: string[] = [];
    if (isEditing && draftOrder) {
      const inDraft = new Set(draftOrder);
      for (const id of DASHBOARD_WIDGET_IDS) {
        if (effectiveHidden.has(id) || !inDraft.has(id)) {
          lines.push(`[data-dashboard-widget="${id}"]{display:none}`);
        }
      }
      draftOrder.forEach((id, idx) => {
        if (!effectiveHidden.has(id)) {
          lines.push(`[data-dashboard-widget="${id}"]{order:${idx}}`);
        }
      });
    } else {
      for (const id of hiddenWidgetIds) {
        lines.push(`[data-dashboard-widget="${id}"]{display:none}`);
      }
      // Apply saved order outside edit mode (not only while isEditing).
      preferences.dashboardWidgets.forEach((id, idx) => {
        if ((DASHBOARD_WIDGET_IDS as readonly string[]).includes(id) && !hiddenWidgetIds.includes(id as DashboardWidgetId)) {
          lines.push(`[data-dashboard-widget="${id}"]{order:${idx}}`);
        }
      });
    }
    return lines.join("\n");
  }, [hiddenWidgetIds, isEditing, draftOrder, effectiveHidden, preferences.dashboardWidgets]);

  // Persist preferences (order + visibility as a single array) to /api/preferences
  // and localStorage. The server stores `dashboardWidgets` as the ordered list
  // of *visible* widgets.
  const persistPreferences = useCallback(
    async (order: DashboardWidgetId[], hidden: Set<DashboardWidgetId>) => {
      const visibleOrder = order.filter((id) => !hidden.has(id));
      layoutChangedRef.current = true;
      setPreferences({ dashboardWidgets: visibleOrder });
      mergeUserPreferencesCache({ dashboardWidgets: visibleOrder });
      try {
        await api.put("/api/preferences", { dashboardWidgets: visibleOrder });
        setPreferenceError(null);
      } catch (error) {
        setPreferenceError(getErrorMessage(error, t("dashboard.preferences-save-failed")));
      }
    },
    [t],
  );

  const handleEnterEdit = useCallback(() => {
    setIsEditing(true);
    // Seed full order: current visible order first, then previously-hidden
    // widgets so the toolbar can re-show them without requiring "reset all".
    const visible = preferences.dashboardWidgets.filter((id): id is DashboardWidgetId =>
      (DASHBOARD_WIDGET_IDS as readonly string[]).includes(id),
    );
    const visibleSet = new Set(visible);
    const previouslyHidden = DASHBOARD_WIDGET_IDS.filter((id) => !visibleSet.has(id));
    setDraftOrder([...visible, ...previouslyHidden]);
    setDraftHidden(new Set(previouslyHidden));
  }, [preferences.dashboardWidgets]);

  const handleExitEdit = useCallback(async () => {
    if (draftOrder) {
      await persistPreferences(draftOrder, draftHidden ?? new Set());
    }
    setIsEditing(false);
    setDraftOrder(null);
    setDraftHidden(null);
    setDragId(null);
  }, [draftOrder, draftHidden, persistPreferences]);

  const handleReset = useCallback(() => {
    setDraftOrder([...DASHBOARD_WIDGET_IDS]);
    setDraftHidden(new Set());
  }, []);

  const handleMove = useCallback((id: DashboardWidgetId, by: -1 | 1) => {
    setDraftOrder((prev) => {
      const order = prev ?? [...DASHBOARD_WIDGET_IDS];
      const from = order.indexOf(id);
      const to = from + by;
      if (from < 0 || to < 0 || to >= order.length) return order;
      const next = [...order];
      [next[from], next[to]] = [next[to]!, next[from]!];
      return next;
    });
  }, []);

  const handleToggleVisibility = useCallback((id: DashboardWidgetId) => {
    // Keep draft order complete so un-hiding never drops a widget permanently.
    setDraftOrder((prev) => {
      const order = prev ?? [...DASHBOARD_WIDGET_IDS];
      return order.includes(id) ? order : [...order, id];
    });
    setDraftHidden((prev) => {
      const base = prev ?? new Set<DashboardWidgetId>();
      const next = new Set(base);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  // HTML5 drag-and-drop wiring — only enabled in edit mode.
  const handleDragStart = useCallback(
    (id: DashboardWidgetId) => (e: React.DragEvent) => {
      if (!isEditing) return;
      setDragId(id);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", id);
    },
    [isEditing],
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!isEditing) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    },
    [isEditing],
  );

  const handleDrop = useCallback(
    (targetId: DashboardWidgetId) => (e: React.DragEvent) => {
      if (!isEditing) return;
      e.preventDefault();
      const sourceId = (e.dataTransfer.getData("text/plain") as DashboardWidgetId) || dragId;
      if (!sourceId || sourceId === targetId) return;
      setDraftOrder((prev) => {
        const order = prev ?? [...preferences.dashboardWidgets];
        const srcIdx = order.indexOf(sourceId);
        const dstIdx = order.indexOf(targetId);
        if (srcIdx < 0 || dstIdx < 0) return order;
        const next = [...order];
        next.splice(srcIdx, 1);
        next.splice(dstIdx, 0, sourceId);
        return next;
      });
      setDragId(null);
    },
    [isEditing, dragId, preferences.dashboardWidgets],
  );

  const handleDragEnd = useCallback(() => {
    setDragId(null);
  }, []);

  // Wire draggable + listeners on each widget via React useEffect (replaces inline <script>).
  useEffect(() => {
    if (!isEditing) return;
    const root = gridRef.current;
    if (!root) return;

    const widgets = root.querySelectorAll<HTMLElement>("[data-dashboard-widget]");
    const cleanups: (() => void)[] = [];
    widgets.forEach((w) => {
      w.setAttribute("draggable", "true");
      const id = w.getAttribute("data-dashboard-widget") as DashboardWidgetId | null;
      if (!id) return;
      const onStart = handleDragStart(id) as unknown as EventListener;
      const onOver = handleDragOver as unknown as EventListener;
      const onDrop = handleDrop(id) as unknown as EventListener;
      w.addEventListener("dragstart", onStart);
      w.addEventListener("dragover", onOver);
      w.addEventListener("drop", onDrop);
      cleanups.push(() => {
        w.removeEventListener("dragstart", onStart);
        w.removeEventListener("dragover", onOver);
        w.removeEventListener("drop", onDrop);
        w.removeAttribute("draggable");
      });
    });

    return () => cleanups.forEach((fn) => fn());
  }, [isEditing, handleDragStart, handleDragOver, handleDrop]);


  // Render a per-widget wrapper that exposes dnd + order attributes when editing.
  // Done as a CSS-injection strategy (no React.Children.map re-ordering), so
  // the existing dashboard sections stay mounted in the same order React rendered
  // them — we just adjust `order` via inline CSS.
  return (
    <>
      <style>{visibleStyle}</style>
      {preferenceError ? <Notice tone="danger" onDismiss={() => setPreferenceError(null)} dismissLabel={t("common.close")} className="mb-4">{preferenceError}</Notice> : null}
      {/* 系统设置关闭拖拽时, 整个工具栏不再渲染 */}
      {dragReorderEnabled ? (
        <DashboardCustomizeToolbar
          isEditing={isEditing}
          onEnterEdit={handleEnterEdit}
          onExitEdit={() => {
            void handleExitEdit();
          }}
          onReset={handleReset}
          order={draftOrder ?? DASHBOARD_WIDGET_IDS}
          hiddenIds={effectiveHidden}
          onMove={handleMove}
          onToggleVisibility={handleToggleVisibility}
        />
      ) : null}
      <div
        ref={gridRef}
        className="grid grid-cols-1 gap-4"
        data-dashboard-edit={isEditing ? "true" : "false"}
        {...(isEditing
          ? {
              onDragOver: handleDragOver,
              onDragEnd: handleDragEnd,
            }
          : {})}
      >
        {children}
      </div>
    </>
  );
}
