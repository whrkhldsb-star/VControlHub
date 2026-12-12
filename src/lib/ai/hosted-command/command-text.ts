export function normalizeTail(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value ?? 50);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) return null;
  return parsed;
}

export function normalizeShellLiteral(value: unknown, maxLength = 10_000): string | null {
  if (typeof value !== "string") return null;
  if (value.includes("\0") || value.length > maxLength) return null;
  return value;
}

/** One space per indentation level: the same program, in fewer characters of the 10,000 a command may take. */
export function compactPython(source: string): string {
  return source.replace(/^(?: {4})+/gm, (indent) => " ".repeat(indent.length / 4));
}
