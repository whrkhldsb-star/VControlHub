export type Locale = "zh" | "en";

/** The browser persists the same choice under this name in localStorage and the request cookie. */
export const LOCALE_COOKIE_NAME = "vps-locale";

/** Persisted choices and data-locale use exact application codes, unlike the HTML lang attribute. */
export function isLocale(value: unknown): value is Locale {
  return value === "zh" || value === "en";
}

export type TFn = (key: string, vars?: Record<string, string | number>) => string;

/** "{count|item|items}": one of two forms, chosen by the number given for `count`. */
const PLURAL_FORM = /\{(\w+)\|([^{}|]*)\|([^{}|]*)\}/g;

/**
 * Fill a sentence's placeholders. A plural form "{count|item|items}" takes its first form when the number given
 * for `count` is 1 and its second otherwise: English needs it ("1 items" without it); Chinese has no plural and
 * does not use it. A form whose number is not given stays as it is, like a placeholder.
 */
export function interpolate(
  text: string,
  vars?: Record<string, string | number>,
): string {
  if (!vars) return text;
  const output = text.includes("|")
    ? text.replace(PLURAL_FORM, (form, name: string, one: string, other: string) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? (Number(vars[name]) === 1 ? one : other) : form)
    : text;
  // Interpolate the template once. A value may itself contain literal braces
  // (remote command output, paths, etc.); never interpret it as template text.
  return output.replace(/\{([\w.-]+)\}/g, (placeholder, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : placeholder);
}

/** What the dictionary says under `key`, or null when it has no such entry: `t` then answers with the key itself. */
export function knownLabel(t: TFn, key: string, vars?: Record<string, string | number>): string | null {
  const text = t(key, vars);
  return text === key ? null : text;
}

/** The label of a code. One the dictionary does not know (a newer version's, somebody's own) reads as `fallback`. */
export function labelOr(t: TFn, key: string, fallback: string, vars?: Record<string, string | number>): string {
  return knownLabel(t, key, vars) ?? fallback;
}
