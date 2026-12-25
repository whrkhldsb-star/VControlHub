import type { Locale } from "@/lib/i18n/core";
import { countryFlag, countryName } from "@/lib/public-status/region-flag";
import { cn } from "@/lib/ui/cn";

export function CountryFlag({ code, locale, className }: { code: string | null | undefined; locale: Locale; className?: string }) {
  const flag = countryFlag(code);
  if (!flag || !code) return null;
  const name = countryName(code.toUpperCase(), locale);
  return (
    <span role="img" aria-label={name} title={name} data-country-flag className={cn("inline-block shrink-0 leading-none", className)}>
      {flag}
    </span>
  );
}
