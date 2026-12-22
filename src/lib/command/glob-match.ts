export type GlobToken =
  | { kind: "star" }
  | { kind: "qmark" }
  | { kind: "literal"; char: string }
  | { kind: "class"; negated: boolean; chars: Set<string>; ranges: Array<[number, number]> };

/**
 * The words a shell makes of braces: every alternative of `{a,b}`, and `*` for a sequence (`{1..5}`). `{}`, `{a}` and
 * `${NAME}` stay as they are written. Returns `null` for more than a few dozen words (caller fails closed).
 */
export function expandBraces(word: string): string[] | null {
  const pending = [word];
  const words: string[] = [];
  while (pending.length > 0) {
    if (pending.length + words.length > 64) return null;
    const current = pending.pop()!;
    const brace = /(?<!\$)\{([^{}]*(?:,|\.\.)[^{}]*)\}/.exec(current);
    if (!brace) {
      words.push(current);
      continue;
    }
    const alternatives = brace[1]!.includes(",") ? brace[1]!.split(",") : ["*"];
    pending.push(...alternatives.map((part) => current.slice(0, brace.index) + part + current.slice(brace.index + brace[0].length)));
  }
  return words;
}

/**
 * Parse a POSIX glob pattern into linear DP tokens so glob matching runs in
 * guaranteed O(|pattern| * |target|) time with zero RegExp compilation or
 * catastrophic backtracking (e.g. `*a*a*a*...*z` or repeated glob tokens).
 * Returns `null` on oversized patterns and reversed ranges (caller fails closed).
 */
export function parseSimpleGlob(pattern: string): GlobToken[] | null {
  if (pattern.length > 256) return null;
  const lower = pattern.toLowerCase();
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < lower.length) {
    const ch = lower[i]!;
    if (ch === "*") {
      while (lower[i + 1] === "*") i += 1;
      tokens.push({ kind: "star" });
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
    } else if (ch === "[") {
      // A `]` right after the opening belongs to the class; without a closing one the bracket is an ordinary character.
      const first = lower[i + 1] === "!" || lower[i + 1] === "^" ? i + 2 : i + 1;
      const close = lower.indexOf("]", first + 1);
      if (close === -1) {
        tokens.push({ kind: "literal", char: ch });
        i += 1;
        continue;
      }
      let inner = lower.slice(i + 1, close);
      const negated = inner.startsWith("!") || inner.startsWith("^");
      if (negated) inner = inner.slice(1);
      const chars = new Set<string>();
      const ranges: Array<[number, number]> = [];
      for (let j = 0; j < inner.length; j += 1) {
        if (j + 2 < inner.length && inner[j + 1] === "-") {
          const start = inner.charCodeAt(j);
          const end = inner.charCodeAt(j + 2);
          if (start > end) return null;
          ranges.push([start, end]);
          j += 2;
        } else {
          chars.add(inner[j]!);
        }
      }
      tokens.push({ kind: "class", negated, chars, ranges });
      i = close;
    } else {
      tokens.push({ kind: "literal", char: ch });
    }
    i += 1;
  }
  return tokens;
}

export function matchSimpleGlob(tokens: GlobToken[], target: string): boolean {
  const lower = target.toLowerCase();
  const m = lower.length;
  let prev = new Uint8Array(m + 1);
  let next = new Uint8Array(m + 1);
  prev[0] = 1;

  for (const token of tokens) {
    next.fill(0);
    if (token.kind === "star") {
      for (let j = 0; j <= m; j += 1) {
        if (prev[j] === 1 || (j > 0 && next[j - 1] === 1 && lower[j - 1] !== "/")) {
          next[j] = 1;
        }
      }
    } else if (token.kind === "qmark") {
      for (let j = 1; j <= m; j += 1) {
        if (prev[j - 1] === 1 && lower[j - 1] !== "/") next[j] = 1;
      }
    } else if (token.kind === "literal") {
      for (let j = 1; j <= m; j += 1) {
        if (prev[j - 1] === 1 && lower[j - 1] === token.char) next[j] = 1;
      }
    } else {
      for (let j = 1; j <= m; j += 1) {
        if (prev[j - 1] !== 1) continue;
        const ch = lower[j - 1]!;
        let matched = token.chars.has(ch);
        if (!matched && token.ranges.length > 0) {
          const code = ch.charCodeAt(0);
          for (const [start, end] of token.ranges) {
            if (code >= start && code <= end) {
              matched = true;
              break;
            }
          }
        }
        if (token.negated ? !matched : matched) next[j] = 1;
      }
    }
    const swap = prev;
    prev = next;
    next = swap;
  }
  return prev[m] === 1;
}

function tokenMatchesChar(token: Exclude<GlobToken, { kind: "star" }>, code: number): boolean {
  if (token.kind === "qmark") return true;
  if (token.kind === "literal") return token.char.charCodeAt(0) === code;
  let matched = token.chars.has(String.fromCharCode(code));
  if (!matched) {
    for (const [lo, hi] of token.ranges) {
      if (code >= lo && code <= hi) {
        matched = true;
        break;
      }
    }
  }
  return token.negated ? !matched : matched;
}

function singleCharTokensOverlap(
  a: Exclude<GlobToken, { kind: "star" }>,
  b: Exclude<GlobToken, { kind: "star" }>,
): boolean {
  if (a.kind === "qmark" || b.kind === "qmark") return true;
  if (a.kind === "literal") return tokenMatchesChar(b, a.char.charCodeAt(0));
  if (b.kind === "literal") return tokenMatchesChar(a, b.char.charCodeAt(0));
  for (let code = 0x20; code <= 0x7e; code += 1) {
    if (code === 0x2f || code === 0x5c) continue;
    if (tokenMatchesChar(a, code) && tokenMatchesChar(b, code)) return true;
  }
  return false;
}

/** O(|a| * |b|) DP deciding whether two filename globs have a non-empty intersection. */
export function globsCanIntersect(a: GlobToken[], b: GlobToken[]): boolean {
  const n = a.length;
  const m = b.length;
  const dp: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
  dp[0]![0] = 1;
  for (let i = 0; i <= n; i += 1) {
    for (let j = 0; j <= m; j += 1) {
      if (!dp[i]![j]) continue;
      const ta = i < n ? a[i]! : null;
      const tb = j < m ? b[j]! : null;
      if (ta?.kind === "star") {
        dp[i + 1]![j] = 1;
        if (tb && tb.kind !== "star") dp[i]![j + 1] = 1;
      }
      if (tb?.kind === "star") {
        dp[i]![j + 1] = 1;
        if (ta && ta.kind !== "star") dp[i + 1]![j] = 1;
      }
      if (ta && tb && ta.kind !== "star" && tb.kind !== "star") {
        if (singleCharTokensOverlap(ta, tb)) dp[i + 1]![j + 1] = 1;
      }
    }
  }
  return dp[n]![m] === 1;
}
