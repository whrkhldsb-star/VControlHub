/** Run with `npm run i18n:compile` after changing UI copy; `-- --check` only says whether that was forgotten.
 * Checked in so both webpack and Turbopack see static, separately cacheable imports: the whole dictionary of a language
 * and the part a page without a sign-in needs.
 * translation-boundary.test.ts checks every generated key and value against the source. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publicEntries } from "../src/lib/i18n/public-groups";
import { browserTranslations } from "../src/lib/i18n/ui-catalogs.server";

const directory = join(__dirname, "../src/lib/i18n/catalogs");
const check = process.argv.includes("--check");
if (!check) mkdirSync(directory, { recursive: true });
for (const locale of ["en", "zh"] as const) {
  for (const [name, catalog] of [[locale, browserTranslations[locale]], [`public.${locale}`, publicEntries(browserTranslations[locale])]] as const) {
    const file = join(directory, `${name}.json`), text = JSON.stringify(catalog, null, 2) + "\n";
    if (!check) writeFileSync(file, text);
    else if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== text) {
      console.error(`src/lib/i18n/catalogs/${name}.json is out of date: run npm run i18n:compile`);
      process.exitCode = 1;
    }
  }
}
