/**
 * When a lost desktop is tried again: at once, because the gateway keeps it for a while and joining it takes a
 * moment (see src/lib/rdp/ws-connection), then ever more rarely. After this long without success the page waits for a
 * sign that trying makes sense again: somebody looks at it, or the network is back.
 */
const DELAYS_MS = [500, 2_000, 4_000, 8_000, 15_000] as const;
const WINDOW_MS = 3 * 60_000;

export function createReconnect({ connect, onTry }: { connect(): void; onTry(attempt: number): void }) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tries = 0;
  let outageSince: number | undefined;
  let exhausted = false;
  const start = () => {
    clearTimeout(timer);
    timer = undefined;
    connect();
  };
  const countAnew = () => { tries = 0; outageSince = undefined; exhausted = false; };
  return {
    /** The desktop is back for good: the next outage begins with the shortest delay. */
    countAnew,
    /** Plans the next try; false once the outage has lasted too long. */
    later(): boolean {
      outageSince ??= Date.now();
      if (Date.now() - outageSince >= WINDOW_MS) { exhausted = true; return false; }
      const delay = DELAYS_MS[Math.min(tries, DELAYS_MS.length - 1)]!;
      tries += 1;
      onTry(tries);
      timer = setTimeout(start, delay);
      return true;
    },
    /** Tries now what is planned for later or was given up; false when there is nothing to try. */
    now(): boolean {
      if (!exhausted && timer === undefined) return false;
      countAnew();
      onTry(1);
      start();
      return true;
    },
    /** The tries of this outage have run out. */
    gaveUp: () => exhausted,
    stop() { clearTimeout(timer); },
  };
}
