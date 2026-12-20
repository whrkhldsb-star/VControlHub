/**
 * scripts/i18n-key-completeness.ts
 *
 * Static analyzer that checks every call of a translator with a literal
 * key in `src/` — `t("...")`, a Server Action's `tr("...")`, `apiCopy("...")`,
 * `browserT("...")`, `serviceT("...")`, `translate("...")`, `tt("...")`,
 * `tplT("...")`, `trTpl("...")` and a translator kept in a ref
 * (`tRef.current("...")`) — resolves to a key present in
 * `src/lib/i18n/dictionaries/*.ts` (both zh and en sections).
 *
 * Why this exists: a key that no dictionary has is shown to people as the
 * key itself (`sharesPage.button.compact` instead of "分享"), a key in one
 * language only leaks the other language, and a key nothing asks for is
 * copy that silently drifts from the page. Catching all three at verify
 * time keeps them out of production.
 *
 * Usage:
 *   tsx scripts/i18n-key-completeness.ts
 *
 * Exits non-zero if any missing or orphaned keys are found, so it can
 * be wired into CI / pre-commit.
 */

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import ts from "typescript";

// The repository this file is in; the gate's own test points it at a fixture.
const ROOT = process.env.I18N_KEY_CHECK_ROOT || join(__dirname, "..");
const SRC = join(ROOT, "src");
const DICT_DIR = join(SRC, "lib", "i18n", "dictionaries");
const SKIP_DIRS = new Set(["node_modules", ".next", ".git"]);

function walk(dir: string, exts: string[], out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, exts, out);
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(p);
  }
  return out;
}

const CODE_FILES = walk(SRC, [".ts", ".tsx"]).filter(
  (p) => !p.startsWith(DICT_DIR + sep),
);

const DICT_FILES = walk(DICT_DIR, [".ts"]);

// --- Collect translation keys referenced in code ---
const used = new Set<string>();
const referencedLiterals = new Set<string>();
const dynamicKeyPatterns = new Set<string>();
// A key is a dotted path that starts with a letter. A segment may hold the id it translates: a permission scope
// ("apiTokensPage.scope.image:read"), an API path ("openapiSpec.paths./audit.get.summary") or a kebab-case id
// ("healthPage.check.caddy-service.label"). Definitions, literals and template parts share this one set, so a
// key the dictionaries define is always one the code can be seen asking for.
const KEY_CHARS = "a-zA-Z0-9_.:/-";
const keyShape = new RegExp(`^[a-zA-Z][${KEY_CHARS}]+$`);
const keyPart = new RegExp(`^[${KEY_CHARS}]*$`);
const translators = new Set(["t", "tr", "tt", "tplT", "trTpl", "apiCopy", "browserT", "serviceT", "translate", "tRef.current"]);
const labelHelpers = new Set(["label", "enumLabel", "eventLabel"]);

function recordTemplate(parts: string[]) {
  // Only dictionary-shaped templates with a fixed namespace identify a key family.
  if (!/^[a-zA-Z][a-zA-Z0-9_]*\./.test(parts.join("")) || !parts.every(part => keyPart.test(part))) return;
  dynamicKeyPatterns.add(parts.map(part => part.replaceAll(".", "\\.")).join(".+"));
}

for (const file of CODE_FILES) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : callee.getText(source);
      const [key, prefix] = node.arguments;
      if (translators.has(name) && key && ts.isStringLiteralLike(key) && keyShape.test(key.text)) {
        used.add(key.text);
      }
      if (labelHelpers.has(name) && prefix && ts.isStringLiteralLike(prefix) && node.arguments.length >= 3) {
        recordTemplate([prefix.text + ".", ""]);
      }
    } else if (ts.isStringLiteralLike(node) && keyShape.test(node.text)) {
      // Schema metadata and label maps can pass a key to a translator indirectly.
      referencedLiterals.add(node.text);
    } else if (ts.isTemplateExpression(node)) {
      // Visiting the expression tree also reaches translations inside another template.
      recordTemplate([node.head.text, ...node.templateSpans.map(span => span.literal.text)]);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
               ts.isStringLiteralLike(node.left) && node.left.text.endsWith(".")) {
      recordTemplate([node.left.text, ""]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

const patterns = [...dynamicKeyPatterns].map(pattern => new RegExp("^" + pattern + "$"));

// --- Collect keys defined in dictionaries ---
// Every string-named property of a dictionary's `zh` or `en` object is a key, whatever its value looks like, so
// every key is checked, even one that does not fit the shape above.
type DictionaryEntry = { key: string; locale: "zh" | "en"; node: ts.PropertyAssignment };
const dictionaries = DICT_FILES.map((file) => {
  const source = readFileSync(file, "utf8");
  const entries: DictionaryEntry[] = [];
  function visit(node: ts.Node, locale: DictionaryEntry["locale"] | null) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      locale = node.name.text === "zh" || node.name.text === "en" ? node.name.text : null;
    } else if (locale && ts.isPropertyAssignment(node) &&
               (ts.isStringLiteral(node.name) || ts.isNoSubstitutionTemplateLiteral(node.name))) {
      entries.push({ key: node.name.text, locale, node });
    }
    ts.forEachChild(node, (child) => visit(child, locale));
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS), null);
  return { file, source, entries };
});
const definedZh = new Set<string>();
const definedEn = new Set<string>();
for (const { key, locale } of dictionaries.flatMap(({ entries }) => entries)) {
  (locale === "zh" ? definedZh : definedEn).add(key);
}

const definedAll = new Set<string>([...definedZh, ...definedEn]);

for (const key of definedAll) {
  if (referencedLiterals.has(key) || patterns.some(pattern => pattern.test(key))) {
    used.add(key);
  }
}

// --- Diff ---
const missingInDict = [...used].filter((k) => !definedAll.has(k)).sort();
const orphanInDict = [...definedAll].filter((k) => !used.has(k)).sort();
const zhEnMismatch = [...definedAll].filter((k) => definedZh.has(k) !== definedEn.has(k)).sort();

if (process.argv.includes("--prune") && orphanInDict.length > 0) {
	const orphanSet = new Set(orphanInDict);
	let removed = 0;
	for (const { file, source, entries } of dictionaries) {
		const edits = entries.filter(({ key }) => orphanSet.has(key)).map(({ node }) => {
			let end = node.end;
			while (end < source.length && (source[end] === " " || source[end] === "\t")) end++;
			if (source[end] === ",") end++;
			return { start: node.getFullStart(), end };
		});
		removed += edits.length;
		let next = source;
		for (const edit of edits.sort((a, b) => b.start - a.start)) {
			next = next.slice(0, edit.start) + next.slice(edit.end);
		}
		if (edits.length > 0) writeFileSync(file, next, "utf8");
	}
	console.log(`[PRUNE] removed ${removed} locale entries for ${orphanInDict.length} orphan keys`);
	process.exit(0);
}

console.log(`\n[ i18n-key-completeness ]`);
console.log(`  used=${used.size}  definedZh=${definedZh.size}  definedEn=${definedEn.size}`);
console.log(`  missingInDict=${missingInDict.length}  orphanInDict=${orphanInDict.length}  zhEnMismatch=${zhEnMismatch.length}`);

if (missingInDict.length > 0) {
  console.error(`\n[FAIL] ${missingInDict.length} t() key(s) used in code but not in any dictionary (UI falls back to key string):`);
  for (const k of missingInDict) console.error(`  - ${k}`);
}

if (zhEnMismatch.length > 0) {
  console.error(`\n[FAIL] ${zhEnMismatch.length} key(s) present in only one of zh/en (locale fallback leaks):`);
  for (const k of zhEnMismatch) {
    const inZh = definedZh.has(k) ? "zh" : "  ";
    const inEn = definedEn.has(k) ? "en" : "  ";
    console.error(`  - ${k} (${inZh} ${inEn})`);
  }
}

if (orphanInDict.length > 0) {
  console.error(`\n[FAIL] ${orphanInDict.length} unreferenced dictionary key(s):`);
  const preview = process.env.I18N_SHOW_ALL_ORPHANS === "1" ? orphanInDict : orphanInDict.slice(0, 30);
  for (const key of preview) console.error(`  - ${key}`);
  if (orphanInDict.length > preview.length) console.error(`  ... and ${orphanInDict.length - preview.length} more`);
}

if (missingInDict.length > 0 || zhEnMismatch.length > 0 || orphanInDict.length > 0) {
  process.exit(1);
}
console.log("\n[OK] all keys are referenced and resolve in both languages");
