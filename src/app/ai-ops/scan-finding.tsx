import Link from "next/link";
import { formatDateTime } from "@/lib/datetime/format";
import type { AiOpsFinding, AiOpsServerSample, AiOpsLogRecord } from "@/lib/ai/ops/types";
import { useI18n } from "@/lib/i18n/use-locale";

const signals = new Set([
  "alert.noise", "command.failure-burst", "playbook.failure", "server.offline",
  "backup.failure", "job.stale-accumulation", "resource.high-cpu", "resource.high-mem",
  "resource.high-disk", "scan.incomplete", "ai.provider-unavailable",
]);

function Sample({ sample }: { sample: AiOpsServerSample }) {
  const { locale, t } = useI18n();
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 text-xs [overflow-wrap:anywhere]">
      <Link className="py-1 text-[var(--accent)] underline" href={`/servers?serverId=${encodeURIComponent(sample.serverId)}`}>
        {sample.name}
      </Link>
      <span>{sample.value === undefined ? t("aiOpsPage.signal.offline") : `${sample.value}%`}</span>
      <time className="text-[var(--text-muted)]" dateTime={sample.sampledAt}>
        {t("aiOpsPage.signal.sample", { time: formatDateTime(sample.sampledAt, locale) })}
      </time>
    </div>
  );
}

export function ScanFinding({ finding }: { finding: AiOpsFinding }) {
  const { t } = useI18n();
  const known = signals.has(finding.id);
  // Older scans recorded only the aggregate in the rule's sentence.
  const count = finding.count ?? finding.body.match(/^(?:Currently )?(\d+)\b/)?.[1] ?? "—";
  const samples = finding.samples ?? [];
  const checks = finding.id === "scan.incomplete" ? finding.body.match(/unknown: (.+)\.$/)?.[1] : null;
  return (
    <li data-tile className="min-w-0 p-3 [overflow-wrap:anywhere]">
      <div className="font-medium">{known ? t(`aiOpsPage.signal.${finding.id}.title`) : finding.title}</div>
      <div className="text-xs text-[var(--text-muted)]">{t(`aiOpsPage.severity.${finding.severity}`)}</div>
      <p className="my-1 text-xs text-[var(--text-secondary)]">
        {known ? t(`aiOpsPage.signal.${finding.id}.body`, { count }) : finding.body}
        {checks && ` (${checks})`}
      </p>
      {samples.slice(0, 3).map((sample) => <Sample key={sample.serverId} sample={sample} />)}
      {samples.length > 3 && (
        <details className="text-xs">
          <summary className="cursor-pointer py-2">{t("aiOpsPage.signal.more", { count: samples.length - 3 })}</summary>
          {samples.slice(3).map((sample) => <Sample key={sample.serverId} sample={sample} />)}
        </details>
      )}
    </li>
  );
}

export function ScanActionHeading({ action }: { action: AiOpsLogRecord["actions"][number] }) {
  const { t } = useI18n();
  const source = action.id.replace(/\.(reco|autonomous)$/, "");
  const reason = signals.has(source) ? t(`aiOpsPage.signal.${source}.title`) : "reason" in action && action.reason;
  const label = action.action === "alert.evaluate" ? t("aiOpsPage.action.alert")
    : action.action === "cache.purge:stale" ? t("aiOpsPage.action.cleanup") : action.action;
  return (
    <>
      <div className="font-medium">{label}</div>
      <div className="text-xs text-[var(--text-muted)]">{t(`aiOpsPage.risk.${action.risk}`)}</div>
      {reason && <div className="mt-1 text-xs text-[var(--text-secondary)]">{reason}</div>}
    </>
  );
}
