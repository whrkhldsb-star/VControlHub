// Shared by the TypeScript scanner and ESLint. Only these exact name/path pairs are exempt.
/** @type {Readonly<Record<string, string>>} */
export const CANONICAL_HELPERS = {
  isRecord: "src/lib/type-guards.ts",
  formatBytes: "src/lib/format/bytes.ts",
  formatTime: "src/lib/datetime/format.ts",
  readCookie: "src/lib/http/request-cookie.ts",
};

export const TRACKED_HELPERS = {
  isRecord: ["isRecord"],
  isLeaseLostError: ["isLeaseLostError"],
  getWorkerState: ["getWorkerState"],
  formatBytes: ["formatBytes"],
  formatTime: ["formatTime"],
  formatSize: ["formatSize"],
  readCookie: ["readCookie", "extractCookie"],
};
