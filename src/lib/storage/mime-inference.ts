const EXTENSION_MIME_MAP: Record<string, string> = {
  // Images
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".tiff": "image/tiff",
  // Text / markup
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  // Script / code
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".ts": "application/typescript",
  ".tsx": "application/typescript",
  ".jsx": "application/javascript",
  // Data formats
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/x-yaml",
  ".yml": "application/x-yaml",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".tab": "text/tab-separated-values",
  // Documents
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  // Archives
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  // Both read by the online archive viewer; without a type an indexed .tgz
  // or .jar was not previewable and opened only its details.
  ".tgz": "application/gzip",
  ".jar": "application/java-archive",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  // Video
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
  // Audio
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  // Programming languages
  ".sh": "application/x-sh",
  ".py": "text/x-python",
  ".rb": "text/x-ruby",
  ".java": "text/x-java-source",
  ".c": "text/x-c",
  ".cpp": "text/x-c++src",
  ".h": "text/x-c",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".php": "text/x-php",
  // Config / log
  ".log": "text/plain",
  ".env": "text/plain",
  ".conf": "text/plain",
  ".cnf": "text/plain",
  ".ini": "text/plain",
  ".toml": "text/x-toml",
  // Database
  ".sql": "application/sql",
  ".db": "application/x-sqlite3",
  // Binaries
  ".exe": "application/x-msdownload",
  ".dll": "application/x-msdownload",
  ".so": "application/x-sharedlib",
};

/**
 * Guess the MIME type from a full file name (e.g. `"photo.png"`).
 * Extensionless configuration files are recognized by their basename.
 */
export function guessMimeType(fileName: string): string | null {
  if (fileName.toLowerCase() === "sshd_config") return "text/plain";
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot === -1) return null;
  const ext = fileName.slice(lastDot).toLowerCase();
  return EXTENSION_MIME_MAP[ext] ?? null;
}

/** Resolve legacy generic index entries for display only. A specific stored type wins. */
export function previewMimeType(mime: string | null | undefined, name?: string | null): string {
  const type = mime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (type && type !== "application/octet-stream") return type;
  const basename = name?.split(/[\\/]/).at(-1);
  return (basename && guessMimeType(basename)) || type;
}
