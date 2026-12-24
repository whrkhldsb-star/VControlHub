/**
 * Localized raw-error notice shared by the files browser and the share
 * picker's storage surfaces.
 *
 * Renders a localized summary (matched from known error codes via
 * `describeKnownError`) with the raw system message kept as a monospace
 * detail line for diagnosis. Full color on the detail line — a reduced-alpha
 * variant fails axe color-contrast in the light theme.
 */
"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import { Notice } from "@/components/ui-primitives";
import { describeKnownError } from "@/lib/ui/known-error-copy";

export function KnownErrorNotice({
  tone,
  raw,
  className,
}: {
  tone: "warning" | "danger";
  raw: string;
  className?: string;
}) {
  const { t } = useI18n();
  const { summary, detail } = describeKnownError(raw, t);
  return (
    <Notice tone={tone} className={className}>
      {summary ?? detail}
      {summary && detail ? <code className="mt-1 block break-all font-mono text-xs">{detail}</code> : null}
    </Notice>
  );
}
