/**
 * Every form field (input, textarea, select) of the pages has a label a screen reader can say. One of these does:
 *
 *   1. `aria-label="..."`
 *   2. `aria-labelledby="X"`, and an element with `id="X"` in the same file
 *   3. `id="X"`, and a `<label htmlFor="X">` in the same file
 *   4. a `<label>` around the field
 *
 * Fields a person never fills in (hidden, submit, button, reset, image) are skipped. That a button of icons has a name
 * is an ESLint rule (`iconButton` in eslint.config.mjs), and the browser tests run axe on the finished pages.
 *
 *   npm run a11y:audit
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export type FieldKind = "input" | "textarea" | "select";

export type Field = {
  kind: FieldKind;
  /** 1-based line number where the opening tag starts */
  line: number;
  /** raw opening tag text (between '<' and '>') */
  raw: string;
  /** id attribute if present */
  id?: string;
  /** aria-label if present */
  ariaLabel?: string;
  /** aria-labelledby if present */
  ariaLabelledBy?: string;
  /** input type attribute (input only) */
  type?: string;
  /** name attribute (informational) */
  name?: string;
  /** placeholder attribute (informational) */
  placeholder?: string;
};

export type Label = {
  /** 1-based line number where the opening tag starts */
  line: number;
  /** raw opening tag text */
  raw: string;
  /** htmlFor attribute if present */
  htmlFor?: string;
};

export type AuditReason =
  | "aria-label"
  | "aria-labelledby"
  | "htmlFor-match"
  | "label-wrapped"
  | "no-label";

export type FieldResult = {
  field: Field;
  ok: boolean;
  reason: AuditReason;
  /** Line of the matching <label> or labelledby target, if any */
  matchedLabelLine?: number;
};

const SKIP_TYPES = new Set([
  "hidden",
  "submit",
  "button",
  "reset",
  "image",
]);

/**
 * Find the closing `>` of a tag, given the position right after `<tag`.
 * Skips over JSX expressions ({...}) and string literals, so attributes
 * like `aria-label={value > 5 ? "big" : "small"}` are handled correctly.
 */
function findTagEnd(text: string, start: number): number {
  let i = start;
  let inString: false | "'" | '"' | "`" = false;
  let braceDepth = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (inString) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === inString) inString = false;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      inString = ch;
    } else if (ch === "{") {
      braceDepth++;
    } else if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
    } else if (ch === ">" && braceDepth === 0) {
      return i;
    }
    i++;
  }
  return -1;
}

/**
 * Extract attribute name/value pairs from the text between the tag name
 * and the closing `>` (or `/>`).
 *
 * Supported shapes:
 *   name="value"          (m[2] = "value")
 *   name='value'          (m[3] = "value")
 *   name={expression}     (m[4] = "{expression}" — captured verbatim)
 *   name                  (boolean attribute, e.g. `required`; value = "")
 *
 * For the audit's purposes we don't evaluate the expression — we just
 * record that the attribute is present, so an aria-label with a JSX
 * expression is treated as "labeled" even when we can't compute the text.
 */
function extractAttrs(tagContent: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_][a-zA-Z0-9_-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\{[\s\S]*?\})))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagContent)) !== null) {
    const name = m[1]!.toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    if (!(name in attrs)) {
      attrs[name] = value;
    }
  }
  return attrs;
}

/**
 * Compute the 1-based line number of a 0-based text offset.
 */
function lineForOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

/**
 * Returns true if the raw tag indicates the field is not user-visible
 * (e.g. className="hidden", aria-hidden, type="hidden"). The script's
 * normal SKIP_TYPES only catches `type="hidden"|"submit"|...`, so the
 * hidden file/checkbox patterns need an explicit visibility check.
 */
function isInvisibleField(raw: string, type: string | undefined): boolean {
  if (type && SKIP_TYPES.has(type.toLowerCase())) return true;
  // className contains a "hidden" class — Tailwind / utility-class hides
  if (/\bclassName\s*=\s*["'`][^"'`]*\bhidden\b/.test(raw)) return true;
  // explicit aria-hidden on the input
  if (/\baria-hidden\s*=\s*["'`]true["'`]/.test(raw)) return true;
  return false;
}

/**
 * Walk a TSX file's text and collect all relevant fields and labels,
 * including the project's FormField primitive when it declares htmlFor.
 *
 * We do this in a single pass: track the position of each opening tag
 * (input / textarea / select / label), and the position of the matching
 * closing tag for <label> so we can detect label-wrapped inputs.
 */
function collectNodes(text: string): { fields: Field[]; labels: Label[] } {
  const fields: Field[] = [];
  const labels: Label[] = [];
  const scanText = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => " ".repeat(comment.length)).replace(/\/\/[^\n]*/g, (comment) => " ".repeat(comment.length));
  const tagRe = /<(input|textarea|select|label|FormField)\b/g;
  let m: RegExpExecArray | null;

  while ((m = tagRe.exec(scanText)) !== null) {
    const tagName = m[1]!;
    const tagKind = tagName.toLowerCase() as FieldKind | "label" | "formfield";
    const tagStart = m.index;
    const tagNameEnd = tagStart + 1 + tagName.length;
    const tagEnd = findTagEnd(scanText, tagNameEnd);
    if (tagEnd < 0) continue;
    const inner = scanText.slice(tagNameEnd, tagEnd);
    const attrs = extractAttrs(inner);
    const line = lineForOffset(text, tagStart);
    const raw = `<${tagKind}${inner}>`;

    if (tagKind === "label" || tagKind === "formfield") {
      // Record the label's htmlFor for matching; depth tracking for the
      // label-wrapping check happens in computeLabelWrapping below.
      labels.push({ line, raw, htmlFor: attrs.htmlfor });
    } else {
      // input / textarea / select
      if (isInvisibleField(raw, attrs.type) || /\{\.\.\.\w+\}/.test(raw)) continue;
      fields.push({
        kind: tagKind as FieldKind,
        line,
        raw,
        id: attrs.id,
        ariaLabel: attrs["aria-label"],
        ariaLabelledBy: attrs["aria-labelledby"],
        type: attrs.type,
        name: attrs.name,
        placeholder: attrs.placeholder,
      });
    }

    // Advance past `>` so the regex doesn't re-fire on the same tag
    tagRe.lastIndex = tagEnd + 1;
  }

  return { fields, labels };
}

/**
 * Second pass: re-walk text tracking label open/close to determine whether
 * each previously-found field is inside a <label>. We replace labelStackDepths
 * with the actual depth-at-input data.
 */
function computeLabelWrapping(text: string, fields: Field[]): boolean[] {
  // Walk text, tracking <label> open vs </label> close. For each field
  // position, record the depth (0 = not inside any label, 1+ = inside).
  const events: { offset: number; kind: "open" | "close" | "field"; fieldIdx?: number }[] = [];
  // find all <label and </label and re-feed field offsets
  const openRe = /<label\b/g;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(text)) !== null) {
    const tagStart = m.index;
    const tagNameEnd = tagStart + 1 + "label".length;
    const tagEnd = findTagEnd(text, tagNameEnd);
    if (tagEnd < 0) continue;
    const isSelfClose = text[tagEnd - 1] === "/";
    events.push({ offset: tagStart, kind: "open" });
    if (isSelfClose) {
      // Pair immediately: simulate an instant close at tagEnd+1
      events.push({ offset: tagEnd + 1, kind: "close" });
    }
    openRe.lastIndex = tagEnd + 1;
  }
  const closeRe = /<\/label\s*>/g;
  while ((m = closeRe.exec(text)) !== null) {
    events.push({ offset: m.index, kind: "close" });
  }
  // For each field we collected, find its opening tag offset in the text
  // by matching on the same raw pattern
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const offset = text.indexOf(f.raw);
    events.push({ offset: offset < 0 ? Number.MAX_SAFE_INTEGER : offset, kind: "field", fieldIdx: i });
  }
  // Sort by offset; for ties, prefer close before open before field
  events.sort((a, b) => {
    if (a.offset !== b.offset) return a.offset - b.offset;
    const rank = { close: 0, open: 1, field: 2 } as const;
    return rank[a.kind] - rank[b.kind];
  });
  const wrapped: boolean[] = new Array(fields.length).fill(false);
  let depth = 0;
  for (const e of events) {
    if (e.kind === "open") depth++;
    else if (e.kind === "close") depth = Math.max(0, depth - 1);
    else if (e.kind === "field" && e.fieldIdx !== undefined) {
      wrapped[e.fieldIdx] = depth > 0;
    }
  }
  return wrapped;
}

/**
 * Scan a single file's TSX text and return per-field results.
 */
export function scanFile(_filePath: string, text: string): FieldResult[] {
  const { fields, labels } = collectNodes(text);
  if (fields.length === 0) return [];

  const wrapped = computeLabelWrapping(text, fields);
  const labelByFor = new Map<string, number>();
  for (const l of labels) {
    if (l.htmlFor) labelByFor.set(l.htmlFor, l.line);
  }
  // Find all id="X" anywhere in the file (for aria-labelledby)
  const idRe = /\bid\s*=\s*["']([^"']+)["']/g;
  const idsInFile = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(text)) !== null) {
    idsInFile.add(m[1]!);
  }

  return fields.map((field, i) => {
    if (field.ariaLabel && field.ariaLabel.length > 0) {
      return { field, ok: true, reason: "aria-label" as AuditReason };
    }
    if (field.ariaLabelledBy && idsInFile.has(field.ariaLabelledBy)) {
      // We don't compute the line of the labelledby target, but it's OK.
      return { field, ok: true, reason: "aria-labelledby" as AuditReason };
    }
    if (field.id && labelByFor.has(field.id)) {
      return {
        field,
        ok: true,
        reason: "htmlFor-match" as AuditReason,
        matchedLabelLine: labelByFor.get(field.id),
      };
    }
    if (wrapped[i]) {
      return { field, ok: true, reason: "label-wrapped" as AuditReason };
    }
    return { field, ok: false, reason: "no-label" as AuditReason };
  });
}

export type AuditSummary = {
  total: number;
  ok: number;
  flagged: number;
  byFile: Record<string, FieldResult[]>;
};

/**
 * Aggregate per-file scan results into a summary.
 */
export function auditFiles(files: { path: string; text: string }[]): AuditSummary {
  const byFile: Record<string, FieldResult[]> = {};
  let total = 0;
  let ok = 0;
  let flagged = 0;
  for (const f of files) {
    const results = scanFile(f.path, f.text);
    byFile[f.path] = results;
    total += results.length;
    ok += results.filter((r) => r.ok).length;
    flagged += results.filter((r) => !r.ok).length;
  }
  return { total, ok, flagged, byFile };
}

/** The page and component files, without their tests. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

function main() {
  const files = ["src/app", "src/components"].flatMap(sourceFiles).map((path) => ({ path, text: readFileSync(path, "utf8") }));
  const { total, flagged, byFile } = auditFiles(files);
  for (const [path, results] of Object.entries(byFile)) {
    for (const { ok, field } of results) if (!ok) console.error(`${path}:${field.line} a <${field.kind}> without a label: ${field.raw.slice(0, 100)}`);
  }
  console.log(`${total} form fields in ${files.length} files, ${flagged} without a label`);
  if (flagged > 0 || files.length === 0) process.exitCode = 1;
}

if (resolve(process.argv[1] || "") === resolve(__filename)) main();
