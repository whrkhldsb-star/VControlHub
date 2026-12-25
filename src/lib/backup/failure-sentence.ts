/**
 * A failed backup's reason as one sentence: the first line of what was recorded, up to its first full stop, at most
 * 200 characters. The rest (a tool's output, the command line) stays in the record for whoever unfolds it. Browser-safe.
 */
export function backupFailureSentence(message: string | null | undefined): string | null {
  const line = message?.trim().split(/\r?\n/)[0]?.trim();
  if (!line) return null;
  const stop = /[.。！？!?](?=\s|$)/.exec(line);
  const sentence = stop ? line.slice(0, stop.index + 1) : line;
  return sentence.length > 200 ? `${sentence.slice(0, 199)}…` : sentence;
}
