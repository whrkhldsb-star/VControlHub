import type { ShellSession } from "./shells";

/** Recent output each resumable shell keeps for a reconnect. */
const SSH_OUTPUT_HISTORY_BYTES = 256 * 1024;

/** Keep the shell's most recent output, bounded, with its absolute offsets. */
export function recordShellOutput(session: ShellSession, data: Buffer) {
  session.outputEnd += data.length;
  if (!session.keepAlive) return;
  session.history.push(data);
  session.historyBytes += data.length;
  while (session.historyBytes > SSH_OUTPUT_HISTORY_BYTES) {
    const first = session.history[0]!;
    const excess = session.historyBytes - SSH_OUTPUT_HISTORY_BYTES;
    if (first.length <= excess) {
      session.history.shift();
      session.historyBytes -= first.length;
      session.historyStart += first.length;
    } else {
      session.history[0] = first.subarray(excess);
      session.historyBytes -= excess;
      session.historyStart += excess;
    }
  }
}

/**
 * Where the replay for a reconnect starts. A browser that reports how much
 * output it has (`offset`) continues exactly there while the history still
 * holds it; an older browser that does not continues from the moment the
 * shell lost its socket; a browser that has nothing (offset 0, a reloaded
 * page) gets all the history there is. `truncated` when output between what
 * the browser has and the oldest kept byte is gone.
 */
export function planShellReplay(
  history: { start: number; end: number },
  offset: number | null,
  detachedAt: number | null,
): { from: number; truncated: boolean } {
  const wanted = offset ?? detachedAt ?? history.end;
  if (wanted >= history.end) return { from: history.end, truncated: false };
  if (wanted >= history.start) return { from: wanted, truncated: false };
  return { from: history.start, truncated: true };
}

/** The history from `from` on, cut to a safe start when the beginning is missing. */
export function shellReplay(session: ShellSession, offset: number | null): { from: number; data: Buffer; truncated: boolean } {
  const plan = planShellReplay({ start: session.historyStart, end: session.outputEnd }, offset, session.detachedAt);
  if (plan.from >= session.outputEnd) return { from: session.outputEnd, data: Buffer.alloc(0), truncated: false };
  let data = Buffer.concat(session.history).subarray(plan.from - session.historyStart);
  let from = plan.from;
  if (plan.truncated) {
    const cut = safeReplayStart(data);
    data = data.subarray(cut);
    from += cut;
  }
  return { from, data, truncated: plan.truncated };
}

/**
 * Where a replay may start when the oldest output was dropped: the cut fell at
 * an arbitrary byte, possibly inside an escape sequence or a multi-byte
 * character, which the browser would print as stray text (`[?1049h`). Start
 * after the first line break near the cut, else at the next escape sequence,
 * else at the next UTF-8 character boundary.
 */
export function safeReplayStart(data: Buffer): number {
  const window = data.subarray(0, Math.min(data.length, 4096));
  const lineBreak = window.indexOf(0x0a);
  if (lineBreak >= 0) return lineBreak + 1;
  const escape = window.indexOf(0x1b);
  if (escape >= 0) return escape;
  let index = 0;
  while (index < window.length && (window[index]! & 0xc0) === 0x80) index += 1;
  return index;
}
