import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serveVideoQuality } from "../video-quality";
import type { VideoRendition } from "../video-rendition";

const tools = { windowsHide: true, timeout: 60_000, killSignal: "SIGKILL" } as const;
const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { ...tools, encoding: "utf8" });
const available = encoders.status === 0 && /\blibx264\b/.test(encoders.stdout) &&
  spawnSync("ffprobe", ["-version"], tools).status === 0;

// Use synthetic video and silence. A normal MP4 with its index at the end
// exercises actual HTTP range seeks through the authorized reader.
async function makeVideo(size: string, duration: number, audio: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "video-segment-"));
  try {
    const source = join(dir, "clip.mp4");
    execFileSync("ffmpeg", [
      "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", `color=blue:s=${size}:r=24000/1001:d=${duration}`,
      ...(audio ? ["-f", "lavfi", "-i", `anullsrc=r=44100:cl=stereo:d=${duration}`] : []),
      "-c:v", "libx264", "-threads", "1", "-preset", "ultrafast", "-g", "88", "-c:a", "aac", source,
    ], tools);
    const file = await readFile(source);
    return (segment?: number, quality: VideoRendition = "low") => {
      const suffix = segment === undefined ? "" : "&segment=" + segment;
      const request = new Request(`https://example.org/media?quality=${quality}` + suffix);
      return serveVideoQuality(request, async read => {
        const range = /^bytes=(\d+)-(\d*)$/.exec(read.headers.get("range") ?? "");
        if (!range) return new Response(null, { status: 416 });
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
        if (start > end) return new Response(null, { status: 416 });
        return new Response(new Uint8Array(file.subarray(start, end + 1)), {
          status: 206, headers: {
            "content-type": "video/mp4", "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${file.length}`,
          },
        });
      });
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function inspect(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("video/mp2t");
  const info = execFileSync("ffprobe", [
    "-loglevel", "error", "-show_entries", "stream=codec_name,width,height:packet=stream_index,pts_time,duration_time,flags",
    "-of", "json", "-i", "pipe:0",
  ], { ...tools, encoding: "utf8", input: Buffer.from(await response.arrayBuffer()) });
  return JSON.parse(info) as {
    streams: { codec_name: string; width: number; height: number }[];
    packets: { stream_index: number; pts_time: string; duration_time: string; flags: string }[];
  };
}

describe.skipIf(!available)("video segments with the system FFmpeg tools", () => {
  it("joins 480p and 720p on keyframes without a gap or overlap in video or AAC", async () => {
    const get = await makeVideo("1280x720", 16.1, true);
    const segments = [
      { index: 0, quality: "low", width: 852, height: 480 },
      { index: 1, quality: "720p", width: 1280, height: 720 },
    ] as const;
    for (const { index, quality, width, height } of segments) {
      const { streams, packets } = await inspect(await get(index, quality));
      expect(streams.map(stream => stream.codec_name)).toEqual(["h264", "aac"]);
      expect(streams[0]).toMatchObject({ width, height });
      for (const id of [0, 1]) {
        const track = packets.filter(packet => packet.stream_index === id);
        const last = track.at(-1)!;
        expect(Number(track[0]?.pts_time)).toBeCloseTo(index * 8, 4);
        expect(Number(last.pts_time) + Number(last.duration_time)).toBeCloseTo((index + 1) * 8, 4);
        if (id === 0) expect(track[0]?.flags).toContain("K");
      }
    }
  });

  it.each([
    { size: "1920x1080", width: 1280, height: 720 },
    { size: "1080x1920", width: 720, height: 1280 },
    { size: "640x360", width: 640, height: 360 },
  ])("fits $size into the HD bounds without enlarging it", async ({ size, width, height }) => {
    const get = await makeVideo(size, 1, false);
    const { streams } = await inspect(await get(0, "720p"));
    expect(streams[0]).toMatchObject({ codec_name: "h264", width, height });
  });

  it("retains the last frame of a silent clip extending just 8 ms past a segment boundary", async () => {
    const get = await makeVideo("240x320", 8, false);
    const manifest = await get();
    expect(manifest.status).toBe(200);
    expect(await manifest.text()).toContain("#EXTINF:0.008000,");
    const { streams, packets } = await inspect(await get(1));
    expect(streams).toEqual([expect.objectContaining({ codec_name: "h264", width: 240, height: 320 })]);
    expect(packets[0]?.flags).toContain("K");
    expect(Number(packets[0]?.pts_time)).toBeCloseTo(8, 4);
  });
});
