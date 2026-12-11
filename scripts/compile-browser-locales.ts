/** Run with `npx tsx scripts/compile-browser-locales.ts` after changing UI copy.
 * Checked in so both webpack and Turbopack see two static, separately cacheable imports.
 * translation-boundary.test.ts checks every generated key and value against the source. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { browserTranslations } from "../src/lib/i18n/ui-catalogs.server";

const directory = join(__dirname, "../src/lib/i18n/catalogs");
mkdirSync(directory, { recursive: true });
for (const locale of ["en", "zh"] as const) {
  writeFileSync(join(directory, `${locale}.json`), JSON.stringify(browserTranslations[locale], null, 2) + "\n");
}
