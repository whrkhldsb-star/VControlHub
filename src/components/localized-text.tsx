"use client";

import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";

export function LocalizedText({ textKey, fallback }: { textKey: string; fallback: string }) {
  const { t } = useI18n();
  return <>{labelOr(t, textKey, fallback)}</>;
}
