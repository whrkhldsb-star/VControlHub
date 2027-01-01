import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { VideoRendition } from "../video-rendition";
import { transcodeVideo } from "../video-transcode";

class Tool extends EventEmitter {
  stdout = new PassThrough();
  kill = vi.fn();

  finish(output: string | Buffer, code = 0) {
    this.stdout.end(output);
    this.emit("close", code);
  }
}

const spawn = vi.hoisted(() => vi.fn<(file: string, args: string[], options: SpawnOptions) => Tool>());
vi.mock("node:child_process", () => ({ spawn }));

const url = "http://127.0.0.1:12345/c6a1f60c-cf94-437a-bcc1-f669a61654ac";
const track = { codec_type: "video", width: 1280, height: 720 };
const packet = Buffer.alloc(188, 0x47);
let tool: Tool;
let controller: AbortController;

beforeEach(() => {
  tool = new Tool();
  controller = new AbortController();
  spawn.mockReturnValue(tool);
});

afterEach(() => vi.unstubAllEnvs());

function run(segment: number | null = null, quality: VideoRendition = "low") {
  return transcodeVideo({ url, quality, segment, signal: controller.signal });
}

describe("bounded video transcoding", () => {
  it.each([
    "file:///video.mp4", "http://localhost:12345/" + "x".repeat(32), url.replace("127.0.0.1", "10.0.0.1"),
    url.replace("12345", "65536"), url.replace("127.0.0.1", "user@127.0.0.1"), url + "?next=other",
    url + "/child", url + "#fragment", url + "%2Fvideo", url.replace(":12345/", ":12345/../"),
  ])("rejects a non-bridge URL before starting the tool (%s)", async value => {
    await expect(transcodeVideo({ url: value, quality: "low", segment: null, signal: controller.signal })).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER])("rejects invalid segment %s", async segment => {
    await expect(run(segment)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { stream: "8.008", container: "9", expected: 8.008 },
    { stream: "N/A", container: "120.75", expected: 120.75 },
  ])("uses the video clock when available and otherwise the container clock ($stream)", async ({ stream, container, expected }) => {
    const result = run();
    tool.finish(JSON.stringify({ streams: [{ ...track, duration: stream }], format: { duration: container } }));
    await expect(result).resolves.toBe(expected);
  });

  it.each([
    { streams: [], format: { duration: "60" } },
    { streams: [{ ...track, codec_type: "audio" }], format: { duration: "60" } },
    { streams: [{ ...track, height: 0, duration: "23" }] },
    { streams: [{ ...track, duration: "Infinity" }] },
    { streams: [{ ...track, duration: "0" }], format: { duration: "-5" } },
  ])("rejects unsupported media and unusable clocks", async probe => {
    const result = run();
    tool.finish(JSON.stringify(probe));
    await expect(result).rejects.toThrow();
  });

  it.each([null, 2])("keeps only bridge protocols, bounded inputs and a clean environment for segment %s", async segment => {
    vi.stubEnv("http_proxy", "http://proxy.invalid:1234");
    vi.stubEnv("FFREPORT", "file=report");
    const result = run(segment);
    const [file, args, options] = spawn.mock.calls[0]!;
    expect([file, ...args]).toContain(segment === null ? "ffprobe" : "ffmpeg");
    expect(options).toMatchObject({
      shell: false, stdio: ["ignore", "pipe", "ignore"], signal: controller.signal,
      timeout: expect.any(Number), killSignal: "SIGKILL",
    });
    expect(options.env).not.toHaveProperty("http_proxy");
    expect(options.env).not.toHaveProperty("FFREPORT");
    const value = (key: string) => args[args.indexOf(key) + 1];
    expect(value("-i")).toBe(url);
    expect(value("-protocol_whitelist")).toBe("http,tcp");
    expect(value("-format_whitelist")?.split(",")).not.toContain("hls");
    expect(value("-format_whitelist")?.split(",")).not.toContain("concat");
    expect(args).toEqual(expect.arrayContaining(["-max_pixels", "-max_alloc", "-threads", "-rw_timeout"]));
    if (segment === null) {
      expect(value("-select_streams")).toBe("V:0");
      tool.finish(JSON.stringify({ streams: [{ ...track, duration: "9" }] }));
      await expect(result).resolves.toBe(9);
    } else {
      expect(value("-t")).toBe("8");
      expect(value("-output_ts_offset")).toBe("16");
      expect(args).toEqual(expect.arrayContaining(["libx264", "aac", "0:a:0?", "mpegts", "pipe:1"]));
      tool.finish(packet);
      await expect(result).resolves.toEqual(packet);
    }
  });

  it.each([
    { quality: "low", video: "550k", peak: "680k", audio: "64k" },
    { quality: "720p", video: "1600k", peak: "1950k", audio: "96k" },
  ] as const)("uses the selected bitrate budget for $quality", async ({ quality, video, peak, audio }) => {
    const result = run(1, quality);
    const args = spawn.mock.calls[0]![1];
    const value = (key: string) => args[args.indexOf(key) + 1];
    expect(value("-b:v")).toBe(video);
    expect(value("-maxrate")).toBe(peak);
    expect(value("-b:a")).toBe(audio);
    tool.finish(packet);
    await expect(result).resolves.toEqual(packet);
  });

  it.each([null, 0])("kills a tool exceeding its output budget for segment %s", async segment => {
    const result = run(segment, "720p");
    tool.stdout.write(Buffer.alloc(segment === null ? 65_537 : 3 * 1024 ** 2 + 1));
    expect(tool.kill).toHaveBeenCalledWith("SIGKILL");
    tool.emit("close", null);
    await expect(result).rejects.toThrow();
  });

  it("propagates cancellation only once the child has closed", async () => {
    const result = run(0);
    const settled = vi.fn();
    void result.catch(settled);
    controller.abort();
    tool.emit("error", new Error("Stopped " + url));
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    tool.emit("close", null);
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    await expect(run()).rejects.toMatchObject({ name: "AbortError" });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("keeps the bridge capability out of parser and process errors", async () => {
    const probe = run();
    tool.finish(url);
    await expect(probe).rejects.toThrow(apiCopy("apiCopy.failed.to.read.media.b0e4a112"));
    spawn.mockImplementationOnce(() => { throw new Error("spawn " + url); });
    await expect(run(0)).rejects.toThrow(apiCopy("apiCopy.failed.to.read.media.b0e4a112"));
  });

  it.each([Buffer.alloc(0), Buffer.alloc(188), packet.subarray(0, 187)])("refuses empty or malformed TS output", async data => {
    const result = run(0);
    tool.finish(data);
    await expect(result).rejects.toThrow();
  });
});
