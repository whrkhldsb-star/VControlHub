import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { BusinessError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { isRecord } from "@/lib/type-guards";
import type { VideoRendition } from "./video-rendition";

export const VIDEO_SEGMENT_SECONDS = 8;

// Only self-contained containers. In particular, no playlists, concat scripts,
// image sequences or file access. MOV external data references stay disabled
// by default (the MOV-specific options would make other demuxers reject input).
const inputOptions = [
  "-loglevel", "error", "-max_alloc", "134217728", "-threads", "2",
  "-protocol_whitelist", "http,tcp", "-format_whitelist", "mov,matroska,avi,mpegts,mpeg,flv,asf,ogg",
  "-max_streams", "32", "-max_pixels", "9437184", "-probesize", "8388608", "-analyzeduration", "5000000",
  "-rw_timeout", "10000000",
];

// Leave room for AAC, TS headers and bursts on a 1 Mbps link at 480p and
// within the 3 MiB segment limit at 720p.
const profiles = {
  low: { short: 480, long: 854, video: "550k", peak: "680k", buffer: "1100k", audio: "64k" },
  "720p": { short: 720, long: 1280, video: "1600k", peak: "1950k", buffer: "2400k", audio: "96k" },
};

function segmentArgs(url: string, start: number, quality: VideoRendition) {
  // Fit the display aspect ratio into the source dimensions and the selected
  // landscape or portrait box. yuv420p needs an even number of rows and columns.
  const { short, long, video, peak, buffer, audio } = profiles[quality];
  const height = `min(min(ih,if(gte(dar,1),${short},${long})),min(iw,if(gte(dar,1),${long},${short}))/dar)`;
  const scale = `scale=w='max(2,trunc(${height}*dar/2)*2)':h='max(2,trunc(${height}/2)*2)':flags=fast_bilinear`;
  // A frame can straddle a segment boundary, especially at 23.976/29.97 fps.
  // Let the fps filter see it before trimming on the output clock. Seeking
  // straight to the boundary can otherwise produce an empty final segment.
  const preroll = start ? 1 : 0;
  return [
    "-nostdin", "-filter_threads", "1", ...inputOptions,
    "-ss", String(start - preroll), "-i", url, "-ss", String(preroll), "-t", String(VIDEO_SEGMENT_SECONDS),
    "-map", "0:V:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1", "-sn", "-dn",
    "-vf", `fps=30:start_time=0:round=up,${scale},setsar=1`,
    "-c:v", "libx264", "-threads:v", "1", "-preset", "superfast", "-pix_fmt", "yuv420p",
    "-b:v", video, "-maxrate", peak, "-bufsize", buffer, "-g", "60", "-bf", "0",
    "-c:a", "aac", "-threads:a", "1", "-ac", "2", "-ar", "48000", "-b:a", audio,
    // 8 seconds at 48 kHz is exactly 375 AAC frames. Drop the encoder's
    // negative-time priming packet before moving the fragment onto the VOD timeline.
    "-af", "aresample=48000:first_pts=0", "-bsf:a", "noise=drop='lt(pts,0)'",
    "-output_ts_offset", String(start), "-mpegts_copyts", "1", "-muxdelay", "0", "-f", "mpegts", "pipe:1",
  ];
}

function unavailable() {
  return new BusinessError(apiCopy("apiCopy.failed.to.read.media.b0e4a112"));
}

function runTool(tool: "ffprobe" | "ffmpeg", args: string[], signal: AbortSignal): Promise<Buffer> {
  const probe = tool === "ffprobe";
  const limit = probe ? 64 * 1024 : 3 * 1024 * 1024;
  // prlimit execs the tool in place, so cancellation still targets the actual
  // decoder. Other platforms retain the allocation, pixel, thread and time caps.
  const capped = process.platform === "linux" && existsSync("/usr/bin/prlimit");
  const executable = capped ? "/usr/bin/prlimit" : tool;
  const options = capped ? ["--as=3221225472", "--cpu=30", "--", tool, ...args] : args;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, options, {
      shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      env: {
        NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1",
      },
      signal, timeout: probe ? 15_000 : 45_000, killSignal: "SIGKILL",
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      child.kill("SIGKILL");
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) stop();
      else chunks.push(chunk);
    });
    child.stdout.on("error", stop);
    child.on("error", () => { failed = true; });
    child.on("close", code => {
      if (failed || code !== 0 || !size || signal.aborted) reject(unavailable());
      else resolve(Buffer.concat(chunks, size));
    });
  });
}

function videoDuration(output: Buffer) {
  const info: unknown = JSON.parse(output.toString("utf8"));
  if (!isRecord(info) || !Array.isArray(info.streams)) throw unavailable();
  const video: unknown = info.streams[0];
  if (!isRecord(video) || video.codec_type !== "video" || !(Number(video.width) > 0 && Number(video.height) > 0)) {
    throw unavailable();
  }
  // Matroska often reports the duration on the container only. Where both
  // exist use the video clock so a longer audio track adds no empty tail.
  for (const value of [video.duration, isRecord(info.format) && info.format.duration]) {
    if (typeof value !== "number" && typeof value !== "string") continue;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds > 0) return seconds;
  }
  throw unavailable();
}

export async function transcodeVideo(input: {
  url: string; quality: VideoRendition; segment: number | null; signal: AbortSignal;
}): Promise<number | Buffer> {
  const { url, quality, segment, signal } = input;
  signal.throwIfAborted();
  const bridge = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/[A-Za-z0-9_-]{16,128}$/.exec(url);
  if (!bridge || Number(bridge[1]) > 65535) throw unavailable();
  try {
    if (segment === null) {
      const output = await runTool("ffprobe", [
        ...inputOptions, "-select_streams", "V:0", "-show_entries", "stream=codec_type,width,height,duration:format=duration",
        "-of", "json", "-i", url,
      ], signal);
      return videoDuration(output);
    }
    const start = segment * VIDEO_SEGMENT_SECONDS;
    if (!Number.isSafeInteger(segment) || segment < 0 || !Number.isSafeInteger(start * 1_000_000)) throw unavailable();
    const chunk = await runTool("ffmpeg", segmentArgs(url, start, quality), signal);
    if (chunk.length % 188 !== 0 || chunk[0] !== 0x47) throw unavailable();
    return chunk;
  } catch {
    // Child diagnostics and JSON parse failures can contain the private bridge URL.
    signal.throwIfAborted();
    throw unavailable();
  }
}
