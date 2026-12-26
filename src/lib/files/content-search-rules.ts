import { storageStagingPatterns } from "@/lib/storage/staging-paths";
import type { StorageDriverName } from "@/lib/storage/client";
import { getRuntimeSettingNumberCached } from "@/lib/settings/runtime-cache";
import path from "node:path";
import { createLogger } from "@/lib/logging";
import type { RoleKey } from "@/lib/auth/rbac";
import { shellQuote } from "@/lib/shell-quote";

export type SearchNode = { id: string; name: string; driver: StorageDriverName; basePath: string; teamId: string | null };
export type ContentSearchSession = {
  userId: string;
  roles: RoleKey[];
  currentTeamId: string | null;
};

export const logger = createLogger("files:content-search");

export type ContentSearchResult = {
  filePath: string;
  relativePath: string;
  nodeId: string;
  nodeName: string;
  nodeDriver: string;
  snippets: string[];
  /** One-based source location of each snippet, in the same order. */
  lineNumbers: number[];
};

export type ContentSearchResponse = {
  incomplete?: boolean;
  results: ContentSearchResult[];
  totalMatches: number;
  truncated: boolean;
};

export const MAX_RESULTS = 100;
/** Directory levels a LOCAL search descends; deeper ones count as not searched. */
export const MAX_DEPTH = 10;
/** Budgets for a LOCAL content search: a tree walk per request stops here. */
export const LOCAL_SEARCH_TIME_BUDGET_MS = 10_000;
export const LOCAL_SEARCH_FILE_BUDGET = 5_000;

/** One node's matches, and whether it stopped before finding them all. */
export type NodeSearchOutcome = Omit<ContentSearchResponse, "totalMatches">;
export const MAX_SNIPPETS_PER_FILE = 5;
const MAX_SNIPPET_LENGTH = 200;
/** Files above `storage.contentSearchMaxFileBytes` (default 1 MiB) are skipped. */
export const maxFileSizeBytes = () => getRuntimeSettingNumberCached("storage.contentSearchMaxFileBytes");
export const SEARCH_TIMEOUT_MS = 30_000;

// Text file extensions to search for LOCAL nodes
const SEARCHABLE_EXTENSIONS = new Set([
  ".txt", ".log", ".md", ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg",
  ".conf", ".env", ".sh", ".bash", ".py", ".js", ".ts", ".jsx", ".tsx",
  ".html", ".css", ".scss", ".xml", ".sql", ".csv", ".tsv", ".go", ".rs",
  ".java", ".c", ".cpp", ".h", ".hpp", ".rb", ".php", ".pl", ".swift",
  ".kt", ".scala", ".lua", ".r", ".vue", ".svelte", ".gitignore",
  ".dockerfile", ".makefile", ".gradle", ".properties",
]);

// Files without extension that should be searched
const SEARCHABLE_NO_EXT_NAMES = new Set([
  "dockerfile", "makefile", "readme", "license", "changelog",
  "gitignore", "npmrc", "editorconfig", "env",
]);

/**
 * The same files for a remote node's grep, which matches names by glob and by case: "*.ext" for each
 * extension (it also matches ".ext", so ".env" and ".gitignore"), and each whole name as it is usually
 * written. The remote command once carried its own list of 43 extensions, which had drifted from the one
 * above: a search found a Dockerfile, a README or build.gradle on a local node and not on a remote one.
 */
export const REMOTE_SEARCH_INCLUDES = [
  ...[...SEARCHABLE_EXTENSIONS].map((ext) => `*${ext}`),
  ...[...SEARCHABLE_NO_EXT_NAMES].flatMap((name) => [name, name[0]!.toUpperCase() + name.slice(1), name.toUpperCase()]),
].map((glob) => `--include='${glob}'`).join(" ");
export const REMOTE_SEARCH_EXCLUDES = storageStagingPatterns.map(glob => `--exclude=${shellQuote(glob)} --exclude-dir=${shellQuote(glob)}`).join(" ");

export function isSearchableFile(filename: string): boolean {
  const lower = filename.toLowerCase();
  const ext = path.extname(lower);
  if (ext && SEARCHABLE_EXTENSIONS.has(ext)) return true;
  if (!ext && SEARCHABLE_NO_EXT_NAMES.has(lower)) return true;
  // ".env", ".gitignore", ".npmrc": Node gives a leading-dot name no
  // extension, and the name list was written without the dot, so neither
  // check matched and these files were never searched.
  if (!ext && lower.startsWith(".") && SEARCHABLE_NO_EXT_NAMES.has(lower.slice(1))) return true;
  return false;
}

export function truncateSnippet(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length <= MAX_SNIPPET_LENGTH) return trimmed;
  return trimmed.slice(0, MAX_SNIPPET_LENGTH) + "...";
}

/**
 * Escape a string for use in grep's basic regex (SFTP/remote path).
 * We use `grep -F` (fixed string) to avoid regex injection entirely.
 */
export function sanitizeSearchQuery(query: string): string {
  // Remove null bytes and control characters
  return query.replace(/[\x00-\x1f\x7f]/g, "");
}
