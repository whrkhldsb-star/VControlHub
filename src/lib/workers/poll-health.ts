const MAX_RETRY_MS = 60_000;
const REPORT_AFTER_FAILURES = 3;

// The backup queue and its recovery timer share a job type but recover independently.
const host = globalThis as typeof globalThis & { __vcontrolhubFailedPolls?: Map<AbortSignal, string> };
const failures = host.__vcontrolhubFailedPolls ??= new Map<AbortSignal, string>();

export function failedJobPollTypes() {
  return new Set(failures.values());
}

/** Count timer ticks so wall-clock adjustments cannot postpone a retry or create a burst. */
export function createPollSchedule(type: string, intervalMs: number, signal: AbortSignal) {
  const maxIntervals = Math.max(1, Math.floor(MAX_RETRY_MS / Math.max(1, intervalMs)));
  let remaining = 0;
  let consecutive = 0;
  let latest = 0;
  signal.addEventListener("abort", () => failures.delete(signal), { once: true });
  return {
    signal,
    ready() {
      if (!remaining) return true;
      remaining--;
      return false;
    },
    begin() {
      // An older attempt can finish after another tick has already filled a free slot.
      const turn = ++latest;
      return (outcome: "success" | "failure") => {
        if (signal.aborted || turn !== latest) return;
        if (outcome === "success") {
          consecutive = 0;
          remaining = 0;
          failures.delete(signal);
          return;
        }
        consecutive++;
        remaining = Math.min(2 ** (consecutive - 1), maxIntervals) - 1;
        if (consecutive === REPORT_AFTER_FAILURES) failures.set(signal, type);
      };
    },
  };
}
