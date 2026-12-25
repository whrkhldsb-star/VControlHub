/**
 * A setting as a person knows it: its label on the settings page, never its key, which is the code's name. The
 * channels and the offsite backup share labels such as "Password" or "Provider", so theirs begin with their section.
 * Browser-safe: a page and a service pass their own translator.
 */
type Translate = (key: string, vars?: Record<string, string>) => string;

const SHARED_LABELS = new Set(["smtp", "telegram", "wechat", "qq", "offsite"]);

export function settingLabel(key: string, t: Translate): string {
  const labelKey = `settingsClient.field.${key}.label`;
  const label = t(labelKey);
  if (label === labelKey) return t("backend.settings.thisSetting");
  const section = key.split(".")[0]!;
  return SHARED_LABELS.has(section) ? `${t(`settingsClient.schema.section.${section}.title`)} · ${label}` : label;
}
