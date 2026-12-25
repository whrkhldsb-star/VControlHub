import Link from "next/link";
import type { FleetCounts, FleetState } from "@/lib/server/fleet-state-types";
import type { InventoryStatus } from "@/lib/server/inventory";
import type { TFn } from "@/lib/i18n/translations";
import { cn } from "@/lib/ui/cn";

const TONE: Record<FleetState, string> = {
  online: "text-[var(--success)]",
  offline: "text-[var(--danger)]",
  unmanageable: "text-[var(--warning)]",
  unchecked: "text-[var(--text-secondary)]",
};

/**
 * The answer to "are my servers all right": the enabled servers by what their newest check found, each count a link
 * that filters the list (again: back to all). "Unchecked" is counted only when there are any, and a fleet with nothing
 * wrong says so in words.
 */
export function ServerFleetCounts({ counts, active, t }: { counts: FleetCounts; active: InventoryStatus; t: TFn }) {
  const states: FleetState[] = counts.unchecked > 0 ? ["online", "offline", "unmanageable", "unchecked"] : ["online", "offline", "unmanageable"];
  const enabled = counts.online + counts.offline + counts.unmanageable + counts.unchecked;
  return (
    <section aria-label={t("serversPage.fleet.aria")} className="mb-4">
      <div className={cn("grid gap-2", states.length === 4 ? "grid-cols-4" : "grid-cols-3")}>
        {states.map((state) => {
          const selected = active === state;
          const tone = counts[state] > 0 ? TONE[state] : "text-[var(--text-muted)]";
          return (
            <Link
              key={state}
              href={selected ? "/servers" : `/servers?status=${state}`}
              data-tile
              data-fleet-count={state}
              data-selected={selected ? "" : undefined}
              aria-current={selected ? "page" : undefined}
              className="flex min-w-0 flex-col justify-between gap-1 px-3 py-2"
            >
              <span className="break-words text-xs text-[var(--text-muted)]">{t(`serversPage.fleet.${state}`)}</span>
              <span className={cn("text-xl font-semibold leading-none tabular-nums", tone)}>{counts[state]}</span>
            </Link>
          );
        })}
      </div>
      {enabled > 0 && counts.online === enabled ? (
        <p className="mt-2 text-xs text-[var(--text-secondary)]">{t("serversPage.fleet.allOnline", { count: enabled })}</p>
      ) : null}
    </section>
  );
}
