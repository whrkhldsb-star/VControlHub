import Hls, { Fragment, LoaderContextType, PlaylistLevelType, type FragmentLoaderContext } from "hls.js";
import { describe, expect, it, vi } from "vitest";
import { videoSegmentLoader } from "../video-segment-loader";

const segmentUrl = (sn: number, quality = "low") =>
  location.origin + "/api/share/key/files?quality=" + quality + "&file=a%2Fb.mp4&inline=1&segment=" + sn;

// Keep hls.js's real XhrLoader so its setup, timers and callback order are exercised.
class RequestStub extends EventTarget {
  readyState = 0;
  status = 0;
  response = new ArrayBuffer(188);
  responseURL = "";
  onreadystatechange?: () => void;
  open(_method: string, url: string) { this.responseURL = url; this.readyState = 1; }
  abort() { this.readyState = 0; }
  send() {}
  advance(state: number) {
    this.status = 200;
    this.readyState = state;
    this.dispatchEvent(new Event("readystatechange"));
    this.onreadystatechange?.();
  }
}

function setup(playing = true) {
  const video = document.createElement("video");
  const lifetime = new AbortController();
  const Loader = videoSegmentLoader(video, lifetime.signal, () => playing);
  const requests: RequestStub[] = [];
  vi.stubGlobal("XMLHttpRequest", class extends RequestStub {
    override send() { requests.push(this); }
  });
  const fetchNext = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(376)));
  vi.stubGlobal("fetch", fetchNext);

  function load(sn: number, last = false, url = segmentUrl(sn)) {
    const loader = new Loader(Hls.DefaultConfig);
    const frag = new Fragment(PlaylistLevelType.MAIN, location.href);
    Object.assign(frag, { url, sn, start: sn * 8, duration: 8, endList: last });
    const context: FragmentLoaderContext = {
      type: LoaderContextType.MEDIA_FRAGMENT, frag, part: null, responseType: "arraybuffer", url,
    };
    const callbacks = {
      onSuccess: vi.fn(), onProgress: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn(),
    };
    loader.load(context, {
      loadPolicy: Hls.DefaultConfig.fragLoadPolicy.default, timeout: 60_000, maxRetry: 0, retryDelay: 0, maxRetryDelay: 0,
    }, callbacks);
    return { loader, callbacks, context };
  }

  async function headers(index = 0) {
    await expect.poll(() => requests.length).toBe(index + 1);
    const xhr = requests[index]!;
    xhr.advance(2);
    return xhr;
  }
  return { video, lifetime, requests, fetchNext, load, headers };
}

describe("transcoded segment loading", () => {
  it.each(["low", "720p"])("overlaps one %s encode with transfer and consumes it exactly once", async quality => {
    const { load, headers, fetchNext, requests } = setup();
    const first = load(2, false, segmentUrl(2, quality));
    expect(fetchNext).not.toHaveBeenCalled();
    const xhr = await headers();
    expect(fetchNext).toHaveBeenCalledWith(segmentUrl(3, quality), expect.objectContaining({ mode: "same-origin", redirect: "error" }));
    expect(first.callbacks.onSuccess).not.toHaveBeenCalled();
    xhr.advance(4);
    first.loader.destroy();
    expect(fetchNext).toHaveBeenCalledOnce();
    const second = load(3, false, segmentUrl(3, quality));
    await expect.poll(() => second.callbacks.onSuccess.mock.calls.length).toBe(1);
    expect(second.callbacks.onProgress).toHaveBeenCalledWith(second.loader.stats, second.context, expect.any(ArrayBuffer), expect.any(Response));
    expect(second.loader.stats.loaded).toBe(376);
    expect(fetchNext).toHaveBeenLastCalledWith(segmentUrl(4, quality), expect.anything());
    second.loader.destroy();
    const last = load(4, true, segmentUrl(4, quality));
    await expect.poll(() => last.callbacks.onSuccess.mock.calls.length).toBe(1);
    expect(fetchNext).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
    last.loader.destroy();
  });

  it.each(["pause", "seeking", "stop"])("drops only the speculative request on %s", async event => {
    const { video, lifetime, headers, fetchNext, load } = setup();
    const current = load(2);
    const xhr = await headers();
    const signal = fetchNext.mock.calls[0]![1]!.signal!;
    video.currentTime = 17;
    video.dispatchEvent(new Event("seeking"));
    expect(signal.aborted).toBe(false);
    video.currentTime = 25;
    video.dispatchEvent(new Event("seeking"));
    expect(signal.aborted).toBe(false);
    if (event === "stop") lifetime.abort();
    else {
      video.currentTime = 64;
      video.dispatchEvent(new Event(event));
    }
    expect(signal.aborted).toBe(true);
    xhr.advance(4);
    expect(current.callbacks.onSuccess).toHaveBeenCalledOnce();
    current.loader.destroy();
  });

  it("uses the regular loader for a failed speculative response", async () => {
    const { load, headers, fetchNext } = setup();
    fetchNext.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const first = load(0);
    (await headers()).advance(4);
    first.loader.destroy();
    const second = load(1, true);
    const retry = await headers(1);
    expect(retry.responseURL).toBe(segmentUrl(1));
    retry.advance(4);
    expect(second.callbacks.onSuccess).toHaveBeenCalledOnce();
    expect(second.callbacks.onError).not.toHaveBeenCalled();
    second.loader.destroy();
  });

  it("drops the next encode and retries the current segment if the adopted stream breaks mid-body", async () => {
    const { load, headers, fetchNext } = setup();
    const failed = new Response(new ReadableStream({ start(controller) { controller.error(new TypeError()); } }));
    fetchNext.mockResolvedValueOnce(failed);
    const first = load(0);
    (await headers()).advance(4);
    first.loader.destroy();
    const second = load(1);
    const retry = await headers(1);
    expect(retry.responseURL).toBe(segmentUrl(1));
    expect(fetchNext.mock.calls[1]![1]!.signal!.aborted).toBe(true);
    expect(fetchNext.mock.calls[2]![1]!.signal!.aborted).toBe(false);
    retry.advance(4);
    expect(second.callbacks.onSuccess).toHaveBeenCalledOnce();
    second.loader.destroy();
  });

  it("lets HLS abort an adopted, still pending request without emitting success or retrying it", async () => {
    const { load, headers, fetchNext, requests } = setup();
    const pending = Promise.withResolvers<Response>();
    fetchNext.mockReturnValueOnce(pending.promise);
    const first = load(0);
    (await headers()).advance(4);
    first.loader.destroy();
    const second = load(1);
    second.callbacks.onAbort.mockImplementation(() => second.loader.destroy());
    second.loader.abort();
    pending.resolve(new Response("late"));
    await pending.promise;
    expect(fetchNext.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(second.callbacks.onAbort).toHaveBeenCalledOnce();
    expect(second.callbacks.onSuccess).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it.each([
    { playing: false, url: segmentUrl(1) },
    { playing: true, url: "https://other.example/path?quality=low&segment=1" },
    { playing: true, url: segmentUrl(1, "original") },
    { playing: true, url: segmentUrl(9) },
  ])("does not speculate outside active local transcoded segments ($url, playing $playing)", async ({ playing, url }) => {
    const { load, headers, fetchNext } = setup(playing);
    const current = load(1, false, url);
    (await headers()).advance(4);
    expect(fetchNext).not.toHaveBeenCalled();
    current.loader.destroy();
  });
});
