// The custom entry point and Next's route bundles have separate module caches.
const key = Symbol.for("vcontrolhub.web-drain");
type WebDrain = { controller: AbortController; stopWorkers?: () => Promise<void> };
const host = process as NodeJS.Process & { [key]?: WebDrain };
const drain = (): WebDrain => host[key] ??= { controller: new AbortController() };

export function getWebDrainSignal(): AbortSignal {
  return drain().controller.signal;
}

/** Also notifies a subscriber arriving after shutdown has started. */
export function onWebDrain(listener: () => void): () => void {
  const signal = getWebDrainSignal();
  if (signal.aborted) { listener(); return () => {}; }
  signal.addEventListener("abort", listener, { once: true });
  return () => signal.removeEventListener("abort", listener);
}

/** Only an embedded fleet registers here. Web-only processes never load the worker registry. */
export function registerWebWorkerDrain(stop: () => Promise<void>) {
  drain().stopWorkers = stop;
}

export async function beginWebDrain(): Promise<void> {
  const state = drain();
  state.controller.abort();
  await state.stopWorkers?.();
}
