import type {
  FragmentLoaderConstructor, FragmentLoaderContext, HlsConfig, Loader, LoaderCallbacks, LoaderConfiguration,
} from "hls.js";
import { api } from "@/lib/http/api-client";
import { isVideoRendition } from "@/lib/storage/client";

type Segment = {
  url: string;
  controller: AbortController;
  response: Promise<Response | null>;
  from: number;
  until: number;
};

// Each HLS instance owns one speculative request. The server sends headers
// only after encoding, so this overlaps the next encode with the current body.
export function videoSegmentLoader(video: HTMLVideoElement, signal: AbortSignal, playing: () => boolean): FragmentLoaderConstructor {
  let next: Segment | undefined;
  function discard() {
    next?.controller.abort();
    next = undefined;
  }
  video.addEventListener("pause", discard, { signal });
  video.addEventListener("seeking", () => {
    // Keep the request on initial position restore or a seek into the prefetched fragment.
    if (next && (video.currentTime < next.from || video.currentTime >= next.until)) discard();
  }, { signal });
  signal.addEventListener("abort", discard, { once: true });

  function prefetch({ url, frag }: FragmentLoaderContext, timeout: number) {
    if (next || signal.aborted || !playing() || frag.endList || typeof frag.sn !== "number" ||
        typeof AbortSignal.any !== "function" || typeof AbortSignal.timeout !== "function") return;
    const target = new URL(url);
    if (target.origin !== location.origin || !isVideoRendition(target.searchParams.get("quality")) ||
        target.searchParams.get("segment") !== String(frag.sn)) return;
    target.searchParams.set("segment", String(frag.sn + 1));
    const controller = new AbortController();
    const response = api.get<Response>(target.href, {
      raw: true, mode: "same-origin", redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]),
    }).catch(() => null);
    next = { url: target.href, controller, response, from: frag.start, until: frag.end + frag.duration };
  }

  return class implements Loader<FragmentLoaderContext> {
    context: FragmentLoaderContext | null = null;
    private readonly direct: Loader<FragmentLoaderContext>;
    readonly stats;
    private claim?: { controller: AbortController; onAbort: () => void };

    constructor(config: HlsConfig) {
      this.direct = new config.loader({
        ...config,
        xhrSetup: xhr => {
          xhr.addEventListener("readystatechange", () => {
            if (xhr.readyState === 2 && xhr.status === 200 && this.context) {
              prefetch(this.context, config.fragLoadPolicy.default.maxLoadTimeMs);
            }
          });
        },
      }) as Loader<FragmentLoaderContext>;
      this.stats = this.direct.stats;
    }

    load(context: FragmentLoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<FragmentLoaderContext>) {
      this.context = context;
      if (next?.url !== context.url) {
        discard();
        this.direct.load(context, config, callbacks);
        return;
      }
      const claimed = next;
      next = undefined;
      const { controller } = claimed;
      this.claim = { controller, onAbort: () => callbacks.onAbort?.(this.stats, context, null) };
      const stats = this.stats;
      stats.loading.start = performance.now();
      void claimed.response.then(async response => {
        if (controller.signal.aborted) return;
        stats.loading.first = performance.now();
        if (response?.ok) prefetch(context, config.loadPolicy.maxLoadTimeMs);
        const data = response?.ok ? await response.arrayBuffer().catch(() => null) : null;
        if (controller.signal.aborted) return;
        this.claim = undefined;
        if (!data?.byteLength || !response) {
          controller.abort();
          discard();
          stats.loading.start = 0;
          this.direct.load(context, config, callbacks);
          return;
        }
        stats.loading.end = performance.now();
        stats.loaded = stats.total = data.byteLength;
        stats.bwEstimate = data.byteLength * 8000 / Math.max(1, stats.loading.end - stats.loading.first);
        callbacks.onProgress?.(stats, context, data, response);
        callbacks.onSuccess({ url: context.url, data, code: response.status }, stats, context, response);
      });
    }

    abort() {
      const claimed = this.claim;
      if (!claimed) return this.direct.abort();
      this.claim = undefined;
      claimed.controller.abort();
      this.stats.aborted = true;
      claimed.onAbort();
    }

    destroy() {
      this.claim?.controller.abort();
      this.claim = undefined;
      this.direct.destroy();
    }
  };
}
