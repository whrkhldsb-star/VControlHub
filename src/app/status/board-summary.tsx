"use client";

/** The status board's summary tiles, with a per-visitor choice of which to show. */
import { useRef, useState, type ReactNode } from "react";

import { Activity, ArrowDownUp, Clock, MapPin, Settings, Zap } from "@/components/icons";
import { useDismiss } from "@/components/ui/menu";
import { CheckboxField, IconButton } from "@/components/ui-primitives";
import { formatAge } from "@/lib/public-status/format";
import { countryFlag, countryName } from "@/lib/public-status/region-flag";
import type { PublicBoardSummary } from "@/lib/public-status/types";
import { cn } from "@/lib/ui/cn";
import { LiveClock, StateStrip } from "./board-visuals";

import { Rates, Volumes, type Locale, type T } from "./board-nodes";

/* ── Summary tiles ──────────────────────────────────────────────────────── */

export const SUMMARY_TILES = ["clock", "online", "regions", "traffic", "throughput"] as const;
export type SummaryTile = (typeof SUMMARY_TILES)[number];

function Tile({ label, icon, children, detail }: { label: string; icon: ReactNode; children: ReactNode; detail?: ReactNode }) {
  return (
    <div data-tile data-summary-tile className="flex min-w-0 flex-1 flex-col p-3">
      <p className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
        <span aria-hidden className="text-[var(--board-accent,var(--accent))]">{icon}</span>
        {label}
      </p>
      <div className="mt-1.5 min-w-0 truncate text-base font-semibold text-[var(--text-primary)] sm:text-lg">{children}</div>
      {detail ? <div className="mt-auto truncate pt-0.5 text-[11px] text-[var(--text-muted)]">{detail}</div> : null}
    </div>
  );
}

function TileSettings({ available, hidden, onChange, t }: { available: SummaryTile[]; hidden: ReadonlySet<SummaryTile>; onChange: (next: SummaryTile[]) => void; t: T }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useDismiss({
    open,
    onDismiss: (reason) => {
      setOpen(false);
      if (reason === "escape") buttonRef.current?.focus();
    },
    refs: [buttonRef, panelRef],
  });
  return (
    <div className="relative">
      <IconButton
        ref={buttonRef}
        label={t("publicStatus.summary.customize")}
        aria-expanded={open}
        aria-haspopup="true"
        className="h-8 w-8"
        onClick={() => setOpen((value) => !value)}
      >
        <Settings size={15} />
      </IconButton>
      {open ? (
        <div ref={panelRef} data-popover className="absolute right-0 top-full z-20 mt-1 w-56 p-3" role="group" aria-label={t("publicStatus.summary.customize")}>
          <p className="mb-2 text-xs text-[var(--text-muted)]">{t("publicStatus.summary.customizeHint")}</p>
          <div className="flex flex-col gap-1.5">
            {available.map((tile) => (
              <CheckboxField
                key={tile}
                label={t(`publicStatus.summary.tile.${tile}`)}
                checked={!hidden.has(tile)}
                onChange={(event) => {
                  const next = new Set(hidden);
                  if (event.target.checked) next.delete(tile);
                  else next.add(tile);
                  onChange([...next]);
                }}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function BoardSummary({ summary, metrics, nowMs, refreshedAt, generatedAtMs, locale, t, hidden, onHiddenChange }: {
  summary: PublicBoardSummary;
  metrics: string[];
  nowMs: number;
  refreshedAt: number;
  generatedAtMs: number;
  locale: Locale;
  t: T;
  hidden: ReadonlySet<SummaryTile>;
  onHiddenChange: (next: SummaryTile[]) => void;
}) {
  const others = [
    summary.offline ? t("publicStatus.summary.offlineCount", { count: summary.offline }) : null,
    summary.stale ? t("publicStatus.summary.staleCount", { count: summary.stale }) : null,
    summary.unknown ? t("publicStatus.summary.unknownCount", { count: summary.unknown }) : null,
    summary.maintenance ? t("publicStatus.summary.maintenanceCount", { count: summary.maintenance }) : null,
  ].filter(Boolean).join(" · ");
  const countries = summary.countries ?? [];
  const flags = countries.map((country) => countryFlag(country.name)).filter(Boolean);
  const placeCount = countries.length || summary.regions.length;
  const allOnline = summary.total > 0 && summary.online === summary.total;
  const tiles: Array<{ key: SummaryTile; node: ReactNode }> = [
    {
      key: "clock",
      node: (
        <Tile label={t("publicStatus.summary.clock")} icon={<Clock size={13} />}>
          <LiveClock locale={locale} initialMs={generatedAtMs} />
        </Tile>
      ),
    },
    {
      key: "online",
      node: (
        <Tile label={t("publicStatus.summary.online")} icon={<Activity size={13} />} detail={others || t("publicStatus.summary.allOnline")}>
          <span className="font-mono tabular-nums" style={allOnline ? { color: "var(--success)" } : undefined}>
            {summary.online} / {summary.total}
          </span>
          <StateStrip
            label={t("publicStatus.summary.stateStrip", { online: summary.online, total: summary.total })}
            parts={[
              { name: t("publicStatus.status.online"), value: summary.online, color: "var(--success)" },
              { name: t("publicStatus.status.maintenance"), value: summary.maintenance, color: "var(--info)" },
              { name: t("publicStatus.status.stale"), value: summary.stale, color: "var(--warning)" },
              { name: t("publicStatus.status.unknown"), value: summary.unknown, color: "var(--text-muted)" },
              { name: t("publicStatus.status.offline"), value: summary.offline, color: "var(--danger)" },
            ]}
          />
        </Tile>
      ),
    },
    // An owner who has named no place shows no count of none.
    ...(placeCount
      ? [{
          key: "regions" as const,
          node: (
            <Tile
              label={t("publicStatus.summary.regions")}
              icon={<MapPin size={13} />}
              detail={summary.groups.length ? t("publicStatus.summary.groups", { count: summary.groups.length }) : undefined}
            >
              <span className="font-mono tabular-nums">{placeCount}</span>
              {flags.length ? (
                <span
                  data-country-flag
                  className="ml-2 inline-flex flex-wrap items-center gap-1 text-base font-normal leading-none"
                  title={countries.map((country) => `${countryName(country.name, locale)} ${country.online}/${country.total}`).join("\n")}
                >
                  {flags.slice(0, 8).map((flag) => <span key={flag}>{flag}</span>)}
                  {flags.length > 8 ? <span className="font-sans text-xs text-[var(--text-muted)]">+{flags.length - 8}</span> : null}
                </span>
              ) : null}
            </Tile>
          ),
        }]
      : []),
    ...(metrics.includes("traffic")
      ? [{
          key: "traffic" as const,
          node: (
            <Tile label={t("publicStatus.summary.monthTraffic")} icon={<ArrowDownUp size={13} />}>
              <span className="font-mono text-sm tabular-nums sm:text-base">
                <Volumes rx={summary.periodRxBytes} tx={summary.periodTxBytes} t={t} stacked />
              </span>
            </Tile>
          ),
        }]
      : []),
    ...(metrics.includes("network")
      ? [{
          key: "throughput" as const,
          node: (
            <Tile label={t("publicStatus.summary.throughput")} icon={<Zap size={13} />} detail={t("publicStatus.summary.rateNodes", { count: summary.rateNodes })}>
              <span className="font-mono text-sm tabular-nums sm:text-base">
                <Rates rx={summary.rxBytesPerSecond} tx={summary.txBytesPerSecond} t={t} stacked />
              </span>
            </Tile>
          ),
        }]
      : []),
  ];
  const visible = tiles.filter((tile) => !hidden.has(tile.key));
  return (
    <section aria-label={t("publicStatus.summary.label")} className="flex flex-col gap-2">
      {visible.length ? (
        <div className={cn("grid grid-cols-2 gap-2", visible.length === 4 ? "lg:grid-cols-4" : "sm:grid-cols-3 lg:grid-cols-5")}>
          {visible.map((tile) => (
            <div key={tile.key} className={cn("flex min-w-0", tile.key === "clock" && visible.length % 2 === 1 && "col-span-2 sm:col-span-1")}>
              {tile.node}
            </div>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-[var(--text-muted)]">
        <p className="flex flex-wrap gap-x-3 gap-y-0.5">
          <span>{t("publicStatus.summary.lastSample")}{t("common.colon")}{summary.lastSampleAt ? formatAge(summary.lastSampleAt, nowMs, locale) : "—"}</span>
          <span>{t("publicStatus.summary.pageRefreshed", { age: formatAge(new Date(refreshedAt).toISOString(), nowMs, locale) })}</span>
        </p>
        <TileSettings available={tiles.map((tile) => tile.key)} hidden={hidden} onChange={onHiddenChange} t={t} />
      </div>
    </section>
  );
}
