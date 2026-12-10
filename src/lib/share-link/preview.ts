/**
 * What a preview-only share may show in the browser (S3-4).
 *
 * A "preview" link promised a look at the file without a download, and the share page then only said that
 * downloads were disabled: there was nothing to look at. A preview-only link now serves its file inline —
 * never as an attachment — when the browser can show it without running anything from it:
 *
 * - images (no SVG: it can carry script), video and audio in the page's own media elements;
 * - PDF in the browser's viewer;
 * - text-like files as `text/plain` (a shared .html or .js is shown as its source, not run).
 *
 * Anything else stays closed on a preview-only link. The same list decides both what the share page offers
 * and what /api/share/[token] serves, so the page never links to a refusal.
 */
export type SharePreviewKind = "image" | "video" | "audio" | "pdf" | "text";

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif"]);
const VIDEO = new Set(["mp4", "m4v", "webm", "ogv", "mov"]);
const AUDIO = new Set(["mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac"]);
const TEXT = new Set([
  "txt", "text", "log", "md", "markdown", "csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "cfg", "conf",
  "xml", "html", "htm", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp",
  "cs", "php", "sh", "bash", "zsh", "ps1", "bat", "sql", "env", "properties", "gradle", "dockerfile", "srt", "vtt",
]);

/** How the file can be previewed, by its name; null when a preview-only link cannot show it. */
export function sharePreviewKind(fileName: string): SharePreviewKind | null {
  const base = fileName.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (base === "dockerfile" || base === "makefile" || base === "readme") return "text";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 && !base.startsWith(".")) return null;
  const extension = base.slice(dot + 1);
  if (IMAGE.has(extension)) return "image";
  if (VIDEO.has(extension)) return "video";
  if (AUDIO.has(extension)) return "audio";
  if (extension === "pdf") return "pdf";
  if (TEXT.has(extension)) return "text";
  return null;
}

const MEDIA_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", ogv: "video/ogg", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac",
  pdf: "application/pdf",
};

/**
 * The Content-Type a preview is served with: the media type of an image, a video, a sound or a PDF, and
 * `text/plain` for every text-like file, whatever language it is written in.
 */
export function sharePreviewContentType(fileName: string): string | null {
  const kind = sharePreviewKind(fileName);
  if (!kind) return null;
  if (kind === "text") return "text/plain; charset=utf-8";
  const extension = fileName.toLowerCase().split(".").pop() ?? "";
  return MEDIA_TYPES[extension] ?? null;
}
