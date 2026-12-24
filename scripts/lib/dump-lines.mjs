/** A database dump line by line: only what psql reads as SQL may reach it. */
export const ALLOWED_PSQL_META_LINE = /^[ \t]*\\(?:un)?restrict(?:\s+[A-Za-z0-9_-]+)?[ \t]*$/;
// Allow all valid PostgreSQL server/database encodings (e.g. UTF8, SQL_ASCII,
// LATIN1..10, EUC_*, WIN*, KOI8*) while refusing client-only encodings whose
// multibyte trailing 0x5C bytes can eat `\'` escapes (SJIS, SHIFT_JIS_2004,
// BIG5, GBK, GB18030, UHC, JOHAB).
export const SAFE_CLIENT_ENCODING_LINE =
  /^[ \t]*SET[ \t]+(?:(?:SESSION|LOCAL)[ \t]+)?(?:client_encoding[ \t]*(?:=|TO)|NAMES)[ \t]*'?(?:UTF8|UNICODE|SQL_ASCII|LATIN(?:[1-9]|10)|ISO_8859_[5678]|WIN(?:866|874|125[0-8])|KOI8[RU]|EUC_(?:JP|CN|KR|TW|JIS_2004)|MULE_INTERNAL)'?[ \t]*;[ \t]*$/i;
const SQL_IDENT_CHAR = /[A-Za-z0-9_$\x80-\xff]/;

/**
 * Across PostgreSQL 13–17, `psqlscan.l` disagrees on numeric/parameter-prefixed
 * quote and dollar-quote tokens (`1a$q$`, `$1a$q$`, `1$a$`, `1.5$q$`, `1E'...'`,
 * `1U&'...'`). `pg_dump` never emits any of these outside strings or COPY data,
 * so fail closed whenever a `$`, `E'`, or `U&'` immediately follows a digit or
 * `$<digit>` token run.
 */
function hasAmbiguousNumericPrefix(line, pos) {
  if (pos === 0) return false;
  let k = pos - 1;
  while (k >= 0 && SQL_IDENT_CHAR.test(line[k])) k -= 1;
  const runStart = k + 1;
  if (runStart === pos) return false;
  const first = line[runStart];
  if (first >= "0" && first <= "9") return true;
  if (first === "$" && runStart + 1 < pos) {
    const second = line[runStart + 1];
    if (second >= "0" && second <= "9") return true;
  }
  return false;
}

/**
 * Returns true if `psql --version` output indicates a PostgreSQL release that
 * supports the CVE-2025-8714 `\restrict <key>` meta-command (13.22+, 14.19+,
 * 15.14+, 16.10+, 17.6+, 18+).
 */
export function psqlSupportsRestrict(versionOutput) {
  const match = /\b(\d+)\.(\d+)\b/.exec(String(versionOutput ?? ""));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major >= 18) return true;
  if (major === 17) return minor >= 6;
  if (major === 16) return minor >= 10;
  if (major === 15) return minor >= 14;
  if (major === 14) return minor >= 19;
  if (major === 13) return minor >= 22;
  return false;
}

/**
 * Scan a SQL line outside COPY data blocks for unquoted psql backslash
 * meta-commands (e.g. `\!`, `\copy`, `\o`, `\i`, `\gexec`, `\setenv`), tracking
 * single-quoted strings, double-quoted identifiers, dollar-quoted strings, and
 * SQL comments across lines so legitimate string contents pass while CVE-2025-8714
 * style command injections fail fast before psql reads them. Records in
 * `terminators` where each statement on the line ends.
 */
export function scanSqlLineForMetaCommands(line, state, terminators) {
  const startedClean = !state.inSingleQuote && !state.inDoubleQuote && !state.dollarTag && state.blockCommentDepth === 0;
  if (startedClean) {
    if (ALLOWED_PSQL_META_LINE.test(line)) return;
    if (/^[ \t]*\\/.test(line)) {
      throw new Error("Disallowed psql meta-command in database dump");
    }
  }
  let justClosedDollar = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.blockCommentDepth > 0) {
      if (ch === "/" && next === "*") { state.blockCommentDepth += 1; i += 2; continue; }
      if (ch === "*" && next === "/") { state.blockCommentDepth -= 1; i += 2; continue; }
      i += 1;
      continue;
    }
    if (state.dollarTag) {
      if (line.startsWith(state.dollarTag, i)) {
        i += state.dollarTag.length;
        state.dollarTag = null;
        justClosedDollar = true;
        continue;
      }
      i += 1;
      continue;
    }
    if (state.inSingleQuote) {
      if (ch === "'" && next === "'") { i += 2; continue; }
      if (ch === "\\" && state.escapeString && i + 1 < line.length) { i += 2; continue; }
      if (ch === "'") { state.inSingleQuote = false; state.escapeString = false; }
      i += 1;
      continue;
    }
    if (state.inDoubleQuote) {
      if (ch === '"' && next === '"') { i += 2; continue; }
      if (ch === '"') { state.inDoubleQuote = false; }
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") break; // rest of line is a SQL line comment
    if (ch === "/" && next === "*") { state.blockCommentDepth = 1; i += 2; continue; }
    // E'...' / e'...', U&'...', and $tag$...$tag$ are ONLY recognized at identifier
    // boundaries; numeric/parameter-prefixed variants (e.g. `1a$q$`, `$1$a$`, `1E'...'`)
    // lex inconsistently across PG 13–17 and are never emitted by pg_dump, so refuse them.
    const atBoundary = i === 0 || justClosedDollar || !SQL_IDENT_CHAR.test(line[i - 1]);
    justClosedDollar = false;
    if ((ch === "E" || ch === "e") && next === "'") {
      if (hasAmbiguousNumericPrefix(line, i)) {
        throw new Error("Disallowed ambiguous SQL token before escape string in database dump");
      }
      if (atBoundary) {
        state.inSingleQuote = true;
        state.escapeString = true;
        i += 2;
        continue;
      }
    }
    if ((ch === "U" || ch === "u") && next === "&" && line[i + 2] === "'") {
      if (hasAmbiguousNumericPrefix(line, i)) {
        throw new Error("Disallowed ambiguous SQL token before unicode escape string in database dump");
      }
      if (atBoundary) {
        state.inSingleQuote = true;
        state.escapeString = false;
        i += 3;
        continue;
      }
    }
    if ((ch === "U" || ch === "u") && next === "&" && line[i + 2] === '"') {
      if (hasAmbiguousNumericPrefix(line, i) || atBoundary) {
        throw new Error("Disallowed unicode-escaped identifier in database dump");
      }
    }
    if (ch === "'") { state.inSingleQuote = true; state.escapeString = false; i += 1; continue; }
    if (ch === '"') { state.inDoubleQuote = true; i += 1; continue; }
    if (ch === "$") {
      if (hasAmbiguousNumericPrefix(line, i)) {
        throw new Error("Disallowed ambiguous SQL token before dollar delimiter in database dump");
      }
      if (atBoundary) {
        const m = /^\$(?:[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)?\$/.exec(line.slice(i));
        if (m) {
          state.dollarTag = m[0];
          i += m[0].length;
          continue;
        }
      }
    }
    if (ch === "\\") {
      throw new Error("Disallowed psql meta-command in database dump");
    }
    if (ch === ";") terminators.push(i);
    i += 1;
  }
}
