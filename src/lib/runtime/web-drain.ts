// The custom entry point and Next's route bundles have separate module caches.
const key = Symbol.for("vcontrolhub.web-drain");
const host = process as NodeJS.Process & { [key]?: AbortController };
const controller = () => host[key] ??= new AbortController();

export function getWebDrainSignal(): AbortSignal {
  return controller().signal;
}

/** Also notifies a subscriber arriving after shutdown has started. */
export function onWebDrain(listener: () => void): () => void {
  const signal = getWebDrainSignal();
  if (signal.aborted) { listener(); return () => {}; }
  signal.addEventListener("abort", listener, { once: true });
  return () => signal.removeEventListener("abort", listener);
}

export function beginWebDrain(): void {
  controller().abort();
}
