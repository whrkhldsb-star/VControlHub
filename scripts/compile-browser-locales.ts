/** Run with `npm run i18n:compile` after changing UI copy; `-- --check` only says whether that was forgotten.
 * Checked in so both webpack and Turbopack see two static, separately cacheable imports.
 * translation-boundary.test.ts checks every generated key and value against the source. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { browserTranslations } from "../src/lib/i18n/ui-catalogs.server";

const directory = join(__dirname, "../src/lib/i18n/catalogs");
const check = process.argv.includes("--check");
if (!check) mkdirSync(directory, { recursive: true });
for (const locale of ["en", "zh"] as const) {
  const file = join(directory, `${locale}.json`), text = JSON.stringify(browserTranslations[locale], null, 2) + "\n";
  if (!check) writeFileSync(file, text);
  else if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== text) {
    console.error(`src/lib/i18n/catalogs/${locale}.json is out of date: run npm run i18n:compile`);
    process.exitCode = 1;
  }
}
