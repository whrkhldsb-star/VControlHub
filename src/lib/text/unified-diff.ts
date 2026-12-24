/**
 * Pure, dependency-free bounded Myers unified diff builder for `modify_config`
 * previews.
 *
 * Bounds:
 * - Rejects binary content (NUL bytes) immediately (`binary: true`).
 * - Limits line-by-line Myers edit script to ≤5,000 lines per side and edit
 *   distance ≤2,000; larger changes fall back to a bounded summary with
 *   `truncated: true`.
 * - Caps rendered diff output to `maxLines` (default 400) and `maxBytes`
 *   (default 24,000 UTF-8 bytes).
 */

export interface UnifiedDiffOptions {
  path: string;
  context?: number;
  maxBytes?: number;
  maxLines?: number;
}

export interface UnifiedDiffResult {
  diff: string;
  truncated: boolean;
  added: number;
  removed: number;
  binary: boolean;
  /** True when normalized lines are identical but raw line endings / trailing newline differ. */
  newlineOnly?: boolean;
}

type DiffOp = {
  kind: "equal" | "delete" | "insert";
  line: string;
  oldLineNo: number;
  newLineNo: number;
};

const MAX_LINES_PER_SIDE = 5_000;
const MAX_EDIT_DISTANCE = 2_000;
const DEFAULT_CONTEXT = 3;
const DEFAULT_MAX_LINES = 400;
const DEFAULT_MAX_BYTES = 24_000;

function splitLines(text: string): string[] {
  if (!text) return [];
  // Normalize CRLF -> LF for clean unified diff rendering while keeping line count exact.
  const normalized = text.replace(/\r\n/g, "\n");
  const raw = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (raw === "" && !normalized.endsWith("\n")) return [];
  return raw.split("\n");
}

function myersDiff(a: readonly string[], b: readonly string[]): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  const maxD = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = maxD;
  const size = 2 * maxD + 1;
  const v = new Int32Array(size);
  v.fill(-1);
  v[offset + 1] = 0;

  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d++) {
    // What this step reads: one place further than it writes, on either side.
    trace.push(v.slice(Math.max(0, offset - d - 1), offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const kIdx = offset + k;
      let x: number;
      if (k === -d || (k !== d && v[kIdx - 1]! < v[kIdx + 1]!)) {
        x = v[kIdx + 1]!;
      } else {
        x = v[kIdx - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        return backtrack(trace, a, b, d, offset);
      }
    }
  }
  return null;
}

function backtrack(
  trace: readonly Int32Array[],
  a: readonly string[],
  b: readonly string[],
  finalD: number,
  offset: number,
): DiffOp[] {
  const reversed: DiffOp[] = [];
  let x = a.length;
  let y = b.length;

  for (let d = finalD; d > 0; d--) {
    const vPrev = trace[d]!;
    const middle = offset - Math.max(0, offset - d - 1);
    const k = x - y;
    const kIdx = middle + k;
    let prevK: number;
    if (k === -d || (k !== d && vPrev[kIdx - 1]! < vPrev[kIdx + 1]!)) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = vPrev[middle + prevK]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      reversed.push({ kind: "equal", line: a[x - 1]!, oldLineNo: x, newLineNo: y });
      x--;
      y--;
    }

    if (x === prevX) {
      reversed.push({ kind: "insert", line: b[y - 1]!, oldLineNo: x, newLineNo: y });
      y--;
    } else {
      reversed.push({ kind: "delete", line: a[x - 1]!, oldLineNo: x, newLineNo: y });
      x--;
    }
  }

  while (x > 0 && y > 0) {
    reversed.push({ kind: "equal", line: a[x - 1]!, oldLineNo: x, newLineNo: y });
    x--;
    y--;
  }
  while (x > 0) {
    reversed.push({ kind: "delete", line: a[x - 1]!, oldLineNo: x, newLineNo: y });
    x--;
  }
  while (y > 0) {
    reversed.push({ kind: "insert", line: b[y - 1]!, oldLineNo: x, newLineNo: y });
    y--;
  }

  reversed.reverse();
  return reversed;
}

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function clampDiffOutput(
  lines: string[],
  maxLines: number,
  maxBytes: number,
): { diff: string; truncated: boolean } {
  const out: string[] = [];
  let bytes = 0;
  let truncated = false;

  for (const line of lines) {
    if (out.length >= maxLines) {
      truncated = true;
      break;
    }
    const addition = (out.length > 0 ? 1 : 0) + utf8Bytes(line);
    if (bytes + addition > maxBytes) {
      truncated = true;
      break;
    }
    out.push(line);
    bytes += addition;
  }

  return { diff: out.join("\n"), truncated };
}

export function createUnifiedDiff(
  before: string,
  after: string,
  options: UnifiedDiffOptions,
): UnifiedDiffResult {
  if (before.includes("\0") || after.includes("\0")) {
    return { diff: "", truncated: false, added: 0, removed: 0, binary: true };
  }

  const context = Math.max(0, Math.min(20, Math.trunc(options.context ?? DEFAULT_CONTEXT)));
  const maxLines = Math.max(10, Math.trunc(options.maxLines ?? DEFAULT_MAX_LINES));
  const maxBytes = Math.max(512, Math.trunc(options.maxBytes ?? DEFAULT_MAX_BYTES));
  const displayPath = options.path.startsWith("/") ? options.path.slice(1) : options.path;

  const oldLines = splitLines(before);
  const newLines = splitLines(after);

  if (oldLines.length === newLines.length && oldLines.every((line, idx) => line === newLines[idx])) {
    return {
      diff: "",
      truncated: false,
      added: 0,
      removed: 0,
      binary: false,
      ...(before !== after ? { newlineOnly: true } : {}),
    };
  }

  if (oldLines.length > MAX_LINES_PER_SIDE || newLines.length > MAX_LINES_PER_SIDE) {
    const header = [
      `--- a/${displayPath}`,
      `+++ b/${displayPath}`,
      `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
      `# Diff omitted: file exceeds line-diff limit (${oldLines.length} -> ${newLines.length} lines)`,
    ];
    return {
      diff: header.join("\n"),
      truncated: true,
      added: newLines.length,
      removed: oldLines.length,
      binary: false,
    };
  }

  const ops = myersDiff(oldLines, newLines);
  if (!ops) {
    const header = [
      `--- a/${displayPath}`,
      `+++ b/${displayPath}`,
      `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
      `# Diff omitted: edit distance exceeds limit (${oldLines.length} -> ${newLines.length} lines)`,
    ];
    return {
      diff: header.join("\n"),
      truncated: true,
      added: newLines.length,
      removed: oldLines.length,
      binary: false,
    };
  }

  let added = 0;
  let removed = 0;
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (op.kind === "insert") {
      added++;
      changeIndices.push(i);
    } else if (op.kind === "delete") {
      removed++;
      changeIndices.push(i);
    }
  }

  if (changeIndices.length === 0) {
    return { diff: "", truncated: false, added: 0, removed: 0, binary: false };
  }

  // Group change indices into unified hunks separated by > 2 * context equal lines.
  const hunks: Array<{ start: number; end: number }> = [];
  let hunkStart = Math.max(0, changeIndices[0]! - context);
  let hunkEnd = Math.min(ops.length - 1, changeIndices[0]! + context);

  for (let i = 1; i < changeIndices.length; i++) {
    const idx = changeIndices[i]!;
    const nextStart = Math.max(0, idx - context);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.min(ops.length - 1, idx + context);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
      hunkStart = nextStart;
      hunkEnd = Math.min(ops.length - 1, idx + context);
    }
  }
  hunks.push({ start: hunkStart, end: hunkEnd });

  const rendered: string[] = [
    oldLines.length === 0 ? "--- /dev/null" : `--- a/${displayPath}`,
    newLines.length === 0 ? "+++ /dev/null" : `+++ b/${displayPath}`,
  ];

  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let oldStart = 0;
    let newStart = 0;
    const body: string[] = [];

    for (let i = hunk.start; i <= hunk.end; i++) {
      const op = ops[i]!;
      if (op.kind === "equal") {
        if (oldStart === 0) oldStart = op.oldLineNo;
        if (newStart === 0) newStart = op.newLineNo;
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.kind === "delete") {
        if (oldStart === 0) oldStart = op.oldLineNo;
        if (newStart === 0) newStart = op.newLineNo;
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        if (oldStart === 0) oldStart = op.oldLineNo;
        if (newStart === 0) newStart = op.newLineNo;
        newCount++;
        body.push(`+${op.line}`);
      }
    }

    if (oldCount === 0) oldStart = 0;
    if (newCount === 0) newStart = 0;
    rendered.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    rendered.push(...body);
  }

  const clamped = clampDiffOutput(rendered, maxLines, maxBytes);
  return {
    diff: clamped.diff,
    truncated: clamped.truncated,
    added,
    removed,
    binary: false,
  };
}
