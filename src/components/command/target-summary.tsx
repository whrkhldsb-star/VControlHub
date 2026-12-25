import { Disclosure } from "@/components/ui/disclosure";
import { DEFAULT_ROLLOUT_CONCURRENCY } from "@/lib/command/schema";
import { useI18n } from "@/lib/i18n/use-locale";

type Target = { id: string; name: string; host: string; port: number };

/** Both confirmations use the submitted order, including a canary moved ahead of the other targets. */
export function TargetSummary({ targets, firstBatch = DEFAULT_ROLLOUT_CONCURRENCY }: {
  targets: Target[];
  firstBatch?: number;
}) {
  const { t } = useI18n();
  if (!targets.length) return null;
  const rows = targets.map(({ id, name, host, port }, index) => (
    <li key={id} className="flex flex-wrap items-baseline gap-x-2 [overflow-wrap:anywhere]">
      <span className="font-medium">{name}</span>
      <code>{host.includes(":") ? `[${host}]` : host}:{port}</code>
      {targets.length > 1 && index < firstBatch && <span className="text-[var(--accent)]">{t("deploymentsPage.launch.firstBatch")}</span>}
    </li>
  ));
  return (
    <div className="space-y-1 text-xs text-[var(--text-secondary)]">
      <ul className="space-y-1">{rows.slice(0, 3)}</ul>
      {rows.length > 3 && (
        <Disclosure variant="inset" title={t("deploymentsPage.launch.moreTargets", { count: rows.length - 3 })}>
          <ul className="max-h-48 space-y-1 overflow-auto">{rows.slice(3)}</ul>
        </Disclosure>
      )}
    </div>
  );
}
