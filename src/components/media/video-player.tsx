"use client";

import type Hls from "hls.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { Notice, SegmentedControl } from "@/components/ui-primitives";
import { isAbortError } from "@/lib/errors/adapters";
import type { VideoRendition } from "@/lib/storage/client";
import type { videoLabels } from "./video-labels";
import { videoSegmentLoader } from "./video-segment-loader";

type Quality = "original" | VideoRendition;
type Feedback = "switching" | "fallback" | "failed" | "resume";
type Playback = { time: number; playing: boolean; volume: number; muted: boolean; rate: number };

function connectHlsStream(
  video: HTMLVideoElement, href: string, quality: VideoRendition, start: number, playing: () => boolean, fallback: () => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let engine: Hls | undefined;

  async function connect() {
    const url = new URL(href, window.location.href);
    if (url.origin !== window.location.origin) return fallback();
    url.searchParams.delete("download");
    url.searchParams.delete("segment");
    url.searchParams.set("inline", "1");
    url.searchParams.set("quality", quality);
    const native = video.canPlayType("application/vnd.apple.mpegurl") || video.canPlayType("application/x-mpegURL");
    // Some native players always fetch the first segment before seeking. Where
    // MediaSource is available, start directly at the viewer's current position.
    if (native && !window.MediaSource) {
      video.src = url.href;
      return;
    }
    const { default: Hls } = await import("hls.js");
    if (signal.aborted) return;
    if (!Hls.isSupported()) {
      if (native) video.src = url.href;
      else fallback();
      return;
    }
    // The first segment can take 45 seconds to prepare.
    const policy = { default: {
      maxTimeToFirstByteMs: 50_000, maxLoadTimeMs: 60_000, timeoutRetry: null,
      errorRetry: { maxNumRetry: 1, retryDelayMs: 1_000, maxRetryDelayMs: 1_000 },
    } };
    const hls = new Hls({
      startPosition: start, maxBufferLength: 8, maxMaxBufferLength: 16, backBufferLength: 16,
      fLoader: videoSegmentLoader(video, signal, playing),
      manifestLoadPolicy: policy, fragLoadPolicy: policy,
    });
    engine = hls;
    hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal && !signal.aborted) fallback(); });
    // A paused player still needs one segment to display the frame after a seek.
    const pauseIfIdle = () => { if (video.paused && !video.seeking) hls.pauseBuffering(); };
    const resume = () => hls.resumeBuffering();
    hls.on(Hls.Events.FRAG_BUFFERED, pauseIfIdle);
    video.addEventListener("pause", pauseIfIdle, { signal });
    video.addEventListener("seeked", pauseIfIdle, { signal });
    video.addEventListener("seeking", resume, { signal });
    video.addEventListener("play", resume, { signal });
    hls.attachMedia(video);
    hls.loadSource(url.href);
  }

  void connect().catch(() => { if (!signal.aborted) fallback(); });
  return () => {
    controller.abort();
    engine?.destroy();
  };
}

export function VideoPlayer({ href, name, labels, shared, className }: {
  href: string;
  name: string;
  labels: ReturnType<typeof videoLabels>;
  shared?: boolean;
  className?: string;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const pending = useRef<Playback | null>(null);
  const wasPlaying = useRef(false);
  const [source, setSource] = useState<{ quality: Quality; start?: number }>({ quality: "original" });
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const switchTo = useCallback((video: HTMLVideoElement, quality: Quality, failed = false) => {
    if (player.current !== video) return;
    // A second switch before loadedmetadata must keep the first player's position and play intent.
    pending.current ??= {
      time: video.currentTime, playing: (!video.paused || (failed && wasPlaying.current)) && !video.ended,
      volume: video.volume, muted: video.muted, rate: video.playbackRate,
    };
    if (!video.paused) video.pause();
    setSource({ quality, start: pending.current.time });
    setFeedback(failed ? "fallback" : "switching");
  }, []);

  useEffect(() => {
    const video = player.current;
    if (!video) return;
    const disconnect = source.quality !== "original"
      ? connectHlsStream(video, href, source.quality, source.start ?? 0, () => pending.current?.playing ?? !video.paused,
        () => switchTo(video, "original", true))
      : undefined;
    return () => {
      disconnect?.();
      // A detached native player can keep fetching the previous quality even after pause().
      if (!video.isConnected && video.hasAttribute("src") && video.networkState !== video.NETWORK_EMPTY) {
        video.removeAttribute("src");
        video.load();
      }
    };
  }, [href, source, switchTo]);

  function restore(video: HTMLVideoElement) {
    const playback = pending.current;
    if (!playback || video !== player.current) return;
    pending.current = null;
    wasPlaying.current = playback.playing;
    video.muted = playback.muted;
    video.volume = playback.volume;
    video.playbackRate = playback.rate;
    if (playback.time > 0) video.currentTime = Math.min(playback.time, video.duration || playback.time);
    setFeedback(current => current === "switching" ? null : current);
    if (playback.playing) {
      void video.play().catch(error => {
        if (player.current !== video || video.error || isAbortError(error)) return;
        wasPlaying.current = false;
        setFeedback("resume");
      });
    }
  }

  return (
    <div className={`flex w-full min-w-0 flex-col items-center gap-2 ${className ?? ""}`}>
      <video
        key={source.quality}
        ref={player}
        aria-label={name}
        src={source.quality === "original" ? href : undefined}
        controls
        playsInline
        controlsList={shared ? "nodownload" : undefined}
        preload={shared ? "metadata" : undefined}
        autoPlay={!shared && source.start === undefined}
        className={shared ? "max-h-[70vh] w-full rounded-lg bg-black sm:max-h-[50vh]" : "max-h-[80vh] max-w-full rounded-2xl"}
        onLoadedMetadata={event => restore(event.currentTarget)}
        onPlay={() => { wasPlaying.current = true; }}
        onPause={event => { if (!event.currentTarget.error) wasPlaying.current = false; }}
        onPlaying={() => setFeedback(current => current === "resume" ? null : current)}
        onError={event => {
          if (event.currentTarget !== player.current) return;
          if (source.quality !== "original") switchTo(event.currentTarget, "original", true);
          else setFeedback("failed");
        }}
      >
        <track kind="captions" />
        {labels.unsupported}
      </video>
      <SegmentedControl<Quality>
        ariaLabel={labels.quality}
        value={source.quality}
        size="sm"
        className="flex-wrap justify-center max-sm:[&>button]:min-w-9 max-sm:[&>button]:px-1"
        onChange={quality => { if (quality !== source.quality && player.current) switchTo(player.current, quality); }}
        options={[
          { value: "original", label: labels.original },
          { value: "720p", label: labels.hd },
          { value: "low", label: labels.low },
        ]}
      />
      {feedback === "switching" ? <span role="status" className="text-xs text-[var(--text-muted)]">{labels.switching}</span>
        : feedback ? <Notice compact tone={feedback === "failed" ? "danger" : "warning"}>{labels[feedback]}</Notice> : null}
    </div>
  );
}
