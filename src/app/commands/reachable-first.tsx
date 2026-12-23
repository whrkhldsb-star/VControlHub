"use client";

import type { ReactNode } from "react";
import { Disclosure } from "@/components/ui/disclosure";
import { useI18n } from "@/lib/i18n/use-locale";

/**
 * The servers a command can reach first, then one row ("10 台暂不可用") that opens to the others, each with its reason:
 * with most of a fleet offline the list of reasons pushed the command itself screens down. A server that cannot be
 * reached but is chosen already (one named in the address that has gone offline since) stays out of the fold, at the
 * top, so its reason is in sight. `children` renders one server, keyed; without `fold` the rows stay as they are.
 */
export function ReachableFirst<T extends { id: string; available?: boolean }>({ fold = true, rows, chosen, gridClassName, children }: {
  fold?: boolean;
  rows: readonly T[];
  chosen: (id: string) => boolean;
  gridClassName: string;
  children: (row: T) => ReactNode;
}) {
  const { t } = useI18n();
  if (!fold) return <>{rows.map(children)}</>;
  const unavailable = rows.filter((row) => row.available === false);
  const folded = unavailable.filter((row) => !chosen(row.id));
  return <>
    {unavailable.filter((row) => chosen(row.id)).map(children)}
    {rows.filter((row) => row.available !== false).map(children)}
    {folded.length > 0 && (
      <Disclosure variant="inset" className="col-span-full" title={t("commandsPage.unavailableTargets", { count: folded.length })}>
        <div className={gridClassName} data-unavailable-targets>{folded.map(children)}</div>
      </Disclosure>
    )}
  </>;
}
