/** Even a path segment can be a credential. Only the source's origin or protocol belongs in a notification. */
export function downloadSourceLabel(url: string) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.origin : parsed.protocol;
  } catch { return "download"; }
}

// An apostrophe is legal in a URL's path. Stopping there would leave the signature after it in the diagnostic.
export const downloadUrlPattern = /(?:https?:|magnet:\?)[^\s"<>]+/gi;

/** Older workers and external tools sometimes echoed the full signed link in a diagnostic. */
export function withoutDownloadUrls(text: string) {
  return text.replace(downloadUrlPattern, "[URL]");
}
