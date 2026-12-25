import { Disclosure } from "@/components/ui/disclosure";
import { type OffsiteProblem, offsiteProblem } from "@/lib/backup/offsite-status";
import type { TFn } from "@/lib/i18n/core";

export function OffsiteIssue({ t, problem, diagnostic }: { t: TFn; problem?: OffsiteProblem; diagnostic?: string | null }) {
  return (
    <div className="grid min-w-0 gap-1 text-xs leading-5 text-[var(--danger)] [overflow-wrap:anywhere]">
      <p>{t(`backupsPage.offsite.problem.${problem ?? offsiteProblem(diagnostic ?? "")}`)}</p>
      {diagnostic && (
        <Disclosure variant="inset" title={t("settingsClient.channelTest.details")}>
          <code className="ui-mono whitespace-pre-wrap">{diagnostic}</code>
        </Disclosure>
      )}
    </div>
  );
}
