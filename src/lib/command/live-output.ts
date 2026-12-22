import { createLogger } from "@/lib/logging";
import type { BoundedOutputCollector } from "./ssh-executor";

const logger = createLogger("command:live-output");

/** How often a running command's output is stored, at most and only when there is more of it. */
const LIVE_OUTPUT_INTERVAL_MS = 2_500;
/** What a reader of a running command gets: the end of each stream. The whole output is stored when it finishes. */
const LIVE_OUTPUT_BYTES = 16 * 1024;

export type LiveOutput = { stdout: string; stderr: string };
/** Called by an executor whenever more output arrived; `read` returns what there is by then. */
export type OutputListener = (read: () => LiveOutput) => void;

export function readLiveOutput(stdout: BoundedOutputCollector, stderr: BoundedOutputCollector): LiveOutput {
  return { stdout: stdout.recentLines(LIVE_OUTPUT_BYTES), stderr: stderr.recentLines(LIVE_OUTPUT_BYTES) };
}

/**
 * Stores what a running command has printed so far every few seconds, so whoever waits for a long one sees it work.
 * `stop` ends it and waits for a write that is under way: the final result is stored after it, never before.
 */
export function followLiveOutput(store: (output: LiveOutput) => Promise<unknown>) {
  let read: (() => LiveOutput) | null = null;
  let timer: NodeJS.Timeout | null = null;
  let writing: Promise<unknown> = Promise.resolve();
  let stopped = false;
  const onOutput: OutputListener = (next) => {
    read = next;
    if (timer || stopped) return;
    timer = setTimeout(() => {
      timer = null;
      const output = read?.();
      if (stopped || !output || (!output.stdout && !output.stderr)) return;
      // Losing one of these writes loses nothing: the next one, or the final result, carries it.
      writing = store(output).catch((error: unknown) => logger.warn("could not store the output of a running command", { error }));
    }, LIVE_OUTPUT_INTERVAL_MS);
    timer.unref?.();
  };
  return {
    onOutput,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await writing;
    },
  };
}
