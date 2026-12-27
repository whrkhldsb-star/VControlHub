/** Even a path segment can be a credential. Notifications and audits name only the origin or the magnet protocol. */
export function downloadSourceLabel(url: string) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
    return parsed.protocol === "magnet:" ? parsed.protocol : "download";
  } catch { return "download"; }
}

// An apostrophe is legal in a URL's path. Stopping there would leave the signature after it in the diagnostic.
export const downloadUrlPattern = /(?:https?:|magnet:\?)[^\s"<>]+/gi;

/** Older workers and external tools sometimes echoed the full signed link in a diagnostic. */
export function withoutDownloadUrls(text: string, source?: string) {
  // A pasted address can include unescaped spaces. Remove it whole before matching other URLs.
  const original = source?.trim();
  const redacted = original ? text.replaceAll(original, "[URL]") : text;
  return redacted.replace(downloadUrlPattern, "[URL]");
}
