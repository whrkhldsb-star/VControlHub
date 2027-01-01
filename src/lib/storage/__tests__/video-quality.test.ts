import { beforeEach, describe, expect, it, vi } from "vitest";
import { serveVideoQuality } from "../video-quality";
import { transcodeVideo } from "../video-transcode";

vi.mock("../video-transcode", () => ({ transcodeVideo: vi.fn(), VIDEO_SEGMENT_SECONDS: 8 }));
const transcode = vi.mocked(transcodeVideo);
const source = "https://example.test/api/storage/local?nodeId=one&path=folder%2Fa%26b.mp4";
const low = source + "&quality=low";

function ranged(start = 0, end = 9, body: BodyInit = "0123456789".slice(start, end + 1)) {
  return new Response(body, {
    status: 206,
    headers: {
      "content-range": `bytes ${start}-${end}/10`,
      "content-length": String(end - start + 1),
      "content-type": "video/mp4",
    },
  });
}

beforeEach(() => { transcode.mockReset(); });

describe("video quality", () => {
  it.each([
    source, low + "&download=1", low + "&download=true", source + "&quality=720p&download=1",
  ])("passes original reads and attachments straight through %s", async href => {
    const request = new Request(href, { headers: { range: "bytes=4-7" } });
    const original = ranged(4, 7);
    const open = vi.fn(async () => original);
    expect(await serveVideoQuality(request, open)).toBe(original);
    expect(open).toHaveBeenCalledWith(request);
    expect(transcode).not.toHaveBeenCalled();
  });

  it.each(["&segment=-1", "&segment=00", "&segment=1&segment=2", "&quality=low", "&quality=720p", "&segment=10800"])(
    "rejects malformed or out-of-budget requests before opening a source %s", async suffix => {
      const open = vi.fn(async () => ranged());
      expect((await serveVideoQuality(new Request(low + suffix), open)).status).toBe(400);
      expect(open).not.toHaveBeenCalled();
    },
  );

  it.each(["", "1080p", "toString"])("refuses an unsupported rendition %s before reading the file", async quality => {
    const open = vi.fn(async () => ranged());
    expect((await serveVideoQuality(new Request(source + "&quality=" + quality), open)).status).toBe(400);
    expect(open).not.toHaveBeenCalled();
  });

  it("opens only authorized ranges and emits relative, correctly timed segments", async () => {
    const ranges: string[] = [];
    const open = async (request: Request) => {
      expect(request.headers.has("cookie")).toBe(false);
      expect(new URL(request.url).searchParams.has("quality")).toBe(false);
      const range = request.headers.get("range")!;
      ranges.push(range);
      return range === "bytes=0-" ? ranged() : ranged(7, 8);
    };
    let address = "";
    transcode.mockImplementationOnce(async ({ url, segment }) => {
      expect(segment).toBeNull();
      address = url;
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\da-f-]+$/);
      expect((await fetch(url + "wrong")).status).toBe(404);
      expect((await fetch(url, { headers: { range: "bytes=0-2,5-7" } })).status).toBe(416);
      expect(await (await fetch(url)).text()).toBe("0123456789");
      const seek = await fetch(url, { headers: { range: "bytes=7-8" } });
      expect(seek.status).toBe(206);
      expect(await seek.text()).toBe("78");
      return 16.25;
    });
    const request = new Request(low + "&inline=1&password=private", { headers: { cookie: "secret", range: "bytes=8-" } });
    const response = await serveVideoQuality(request, open);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const manifest = await response.text();
    expect(manifest).not.toMatch(/private|secret|https?:/);
    expect(manifest).toContain("#EXTINF:0.250000,");
    const segments = manifest.split("\n").filter(line => line.startsWith("?"));
    expect(segments).toHaveLength(3);
    expect(Object.fromEntries(new URL(segments[2]!, low).searchParams)).toEqual({
      path: "folder/a&b.mp4", nodeId: "one", inline: "1", quality: "low", segment: "2",
    });
    expect(ranges).toEqual(["bytes=0-", "bytes=7-8"]);
    await expect(fetch(address)).rejects.toThrow();
  });

  it.each(["low", "720p"])("keeps %s on each directory share segment and hides the private root and token", async quality => {
    transcode.mockResolvedValueOnce(16);
    const href = `https://example.test/api/share/private-token/files?file=movie.mp4&path=private-root%2Fmovie.mp4&quality=${quality}&inline=1`;
    const manifest = await (await serveVideoQuality(new Request(href), async () => ranged())).text();
    const segments = manifest.split("\n").filter(line => line.startsWith("?"));
    expect(segments).toEqual([0, 1].map(index => `?quality=${quality}&file=movie.mp4&inline=1&segment=${index}`));
    expect(manifest).not.toContain("private");
    transcode.mockResolvedValueOnce(Buffer.from([71, 42]));
    const segment = await serveVideoQuality(new Request(new URL(segments[1]!, href)), async () => ranged());
    expect(segment.status).toBe(200);
    expect(transcode).toHaveBeenLastCalledWith(expect.objectContaining({ quality, segment: 1 }));
  });

  it("returns the selected TS segment and closes an unused first read", async () => {
    const cancel = vi.fn();
    const first = ranged(0, 9, new ReadableStream({ cancel }));
    transcode.mockResolvedValueOnce(Buffer.from([71, 42]));
    const response = await serveVideoQuality(new Request(low + "&segment=9"), async () => first);
    expect(transcode).toHaveBeenCalledWith(expect.objectContaining({ segment: 9 }));
    expect(response.headers.get("content-type")).toBe("video/mp2t");
    expect(response.headers.get("content-length")).toBe("2");
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([71, 42]);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("preserves access errors, refuses incomplete range support and requires video", async () => {
    const forbidden = new Response(null, { status: 403 });
    expect(await serveVideoQuality(new Request(low), async () => forbidden)).toBe(forbidden);
    const audio = ranged();
    audio.headers.set("content-type", "audio/mp4");
    for (const response of [new Response("full file"), ranged(1, 9), audio]) {
      expect((await serveVideoQuality(new Request(low), async () => response)).status).toBe(502);
    }
    expect(transcode).not.toHaveBeenCalled();
  });

  it("waits for an in-flight range to close on cancellation and discards decoder errors", async () => {
    const abort = new AbortController();
    const cancel = vi.fn();
    const opened = Promise.withResolvers<void>();
    const open = async (request: Request) => {
      if (request.headers.get("range") === "bytes=0-") return ranged();
      opened.resolve();
      await new Promise<void>(resolve => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      return ranged(5, 9, new ReadableStream({ cancel }));
    };
    transcode.mockImplementationOnce(async ({ url }) => {
      void fetch(url, { headers: { range: "bytes=5-" } }).catch(() => {});
      await opened.promise;
      abort.abort();
      throw new Error("private decoder message");
    });
    const response = await serveVideoQuality(new Request(low, { signal: abort.signal }), open);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("private decoder message");
    expect(cancel).toHaveBeenCalledOnce();
  });
});
