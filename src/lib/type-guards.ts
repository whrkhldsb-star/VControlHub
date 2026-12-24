/**
 * Type guards shared by every layer. Dependency-free, so foundation code may import it.
 */

/** An object value such as a parsed JSON object or a Prisma `Json` object column: not null, not an array. */
// eslint-disable-next-line no-restricted-syntax -- the shared one
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
