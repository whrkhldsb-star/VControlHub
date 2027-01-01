import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/lib/i18n/dictionaries/media-preview";
import { videoLabels } from "../video-labels";
import { VideoPlayer } from "../video-player";

const hls = vi.hoisted(() => ({
  supported: vi.fn(() => true),
  create: vi.fn(),
  on: vi.fn<(event: string, handler: (event: string, data: { fatal: boolean }) => void) => void>(),
  attachMedia: vi.fn(),
  loadSource: vi.fn(),
  pauseBuffering: vi.fn(),
  resumeBuffering: vi.fn(),
  destroy: vi.fn(),
}));

vi.mock("hls.js", () => ({
  default: class {
    static isSupported = hls.supported;
    static Events = { ERROR: "error", FRAG_BUFFERED: "buffered" };
    constructor(config: unknown) {
      hls.create(config);
      return hls;
    }
  },
}));

const labels = videoLabels(key => en[key]!);
const href = "/api/share/tok/files?file=folder%20a%2Fclip%26b.mp4&inline=1";
const player = () => screen.getByLabelText<HTMLVideoElement>("clip.mp4");
const choose = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => { vi.restoreAllMocks(); });

describe("video quality", () => {
  it("leaves a share on its original file until requested, then uses native HLS without losing playback", () => {
    vi.mocked(HTMLMediaElement.prototype.canPlayType).mockReturnValue("maybe");
    render(<VideoPlayer shared href={href} name="clip.mp4" labels={labels} />);
    const original = player();
    expect(original).toHaveAttribute("src", href);
    expect(original).toHaveAttribute("controlsList", "nodownload");
    expect(original).toHaveAttribute("preload", "metadata");
    expect(original.autoplay).toBe(false);
    expect(original.canPlayType).not.toHaveBeenCalled();
    Object.defineProperty(original, "paused", { value: false });
    Object.defineProperty(original, "networkState", { value: original.NETWORK_LOADING });
    Object.assign(original, { currentTime: 123.5, muted: true, volume: 0.25, playbackRate: 1.5 });

    choose(labels.low);
    const low = player();
    expect(original.pause).toHaveBeenCalledOnce();
    expect(original.load).toHaveBeenCalledOnce();
    expect(original).not.toHaveAttribute("src");
    expect(hls.supported).not.toHaveBeenCalled();
    const url = new URL(low.src);
    expect(url.origin).toBe(location.origin);
    expect(url.pathname).toBe("/api/share/tok/files");
    expect(Object.fromEntries(url.searchParams)).toEqual({ file: "folder a/clip&b.mp4", inline: "1", quality: "low" });
    expect(screen.getByRole("status")).toHaveTextContent(labels.switching);
    fireEvent.loadedMetadata(low);
    expect(low).toMatchObject({ currentTime: 123.5, muted: true, volume: 0.25, playbackRate: 1.5 });
    expect(low.play).toHaveBeenCalledOnce();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps a paused seek through a quick round trip before the new stream is ready", async () => {
    render(<VideoPlayer href={href} name="clip.mp4" labels={labels} />);
    expect(player().autoplay).toBe(true);
    player().currentTime = 56;
    choose(labels.low);
    const stale = player();
    choose(labels.original);
    await act(async () => { await vi.dynamicImportSettled(); });
    fireEvent.loadedMetadata(stale);
    fireEvent.error(stale);
    fireEvent.loadedMetadata(player());
    expect(hls.create).not.toHaveBeenCalled();
    expect(player().currentTime).toBe(56);
    expect(player().autoplay).toBe(false);
    expect(player().play).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([labels.low, labels.hd])("returns from a native %s error to the same paused position", quality => {
    vi.mocked(HTMLMediaElement.prototype.canPlayType).mockReturnValue("probably");
    render(<VideoPlayer shared href={href} name="clip.mp4" labels={labels} />);
    choose(quality);
    fireEvent.loadedMetadata(player());
    player().currentTime = 66;
    fireEvent.error(player());
    expect(player()).toHaveAttribute("src", href);
    fireEvent.loadedMetadata(player());
    expect(player().currentTime).toBe(66);
    expect(player().play).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent(labels.fallback);
  });

  it("switches between HD and data saver without losing a seek or accepting stale errors", async () => {
    render(<VideoPlayer shared href={href} name="clip.mp4" labels={labels} />);
    player().currentTime = 24;
    choose(labels.hd);
    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledOnce());
    const hdUrl = new URL(hls.loadSource.mock.calls[0]![0]);
    expect(Object.fromEntries(hdUrl.searchParams)).toEqual({ file: "folder a/clip&b.mp4", inline: "1", quality: "720p" });
    const hdError = hls.on.mock.calls.find(([event]) => event === "error")![1];
    fireEvent.loadedMetadata(player());
    expect(player().currentTime).toBe(24);
    expect(player().play).not.toHaveBeenCalled();
    Object.defineProperty(player(), "paused", { value: false });
    Object.assign(player(), { currentTime: 29.75, muted: true, volume: 0.4, playbackRate: 1.25 });

    choose(labels.low);
    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2));
    expect(hls.destroy).toHaveBeenCalledOnce();
    expect(hls.create).toHaveBeenLastCalledWith(expect.objectContaining({ startPosition: 29.75 }));
    expect(hls.loadSource).toHaveBeenLastCalledWith(hdUrl.href.replace("quality=720p", "quality=low"));
    act(() => hdError("error", { fatal: true }));
    expect(screen.getByRole("button", { name: labels.low })).toHaveAttribute("aria-pressed", "true");
    fireEvent.loadedMetadata(player());
    expect(player()).toMatchObject({ currentTime: 29.75, muted: true, volume: 0.4, playbackRate: 1.25 });
    expect(player().play).toHaveBeenCalledOnce();

    player().currentTime = 9;
    choose(labels.hd);
    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(3));
    expect(hls.loadSource).toHaveBeenLastCalledWith(hdUrl.href);
    fireEvent.loadedMetadata(player());
    expect(player().currentTime).toBe(9);
    expect(player().play).toHaveBeenCalledOnce();
  });

  it("starts at the requested segment, allows paused seeking and tears down the engine on close", async () => {
    const view = render(<VideoPlayer href="/api/media/id/stream?download=1" name="clip.mp4" labels={labels} />);
    player().currentTime = 91;
    choose(labels.low);
    const low = player();
    await waitFor(() => expect(hls.attachMedia).toHaveBeenCalledWith(low));
    expect(hls.create).toHaveBeenCalledWith(expect.objectContaining({ startPosition: 91 }));
    expect(hls.loadSource).toHaveBeenCalledWith(location.origin + "/api/media/id/stream?inline=1&quality=low");
    fireEvent.loadedMetadata(low);
    hls.on.mock.calls.find(([event]) => event === "buffered")![1]("buffered", { fatal: false });
    expect(hls.pauseBuffering).toHaveBeenCalledOnce();
    fireEvent.seeking(low);
    expect(hls.resumeBuffering).toHaveBeenCalledOnce();
    fireEvent.seeked(low);
    expect(hls.pauseBuffering).toHaveBeenCalledTimes(2);
    fireEvent.play(low);
    expect(hls.resumeBuffering).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(hls.destroy).toHaveBeenCalledOnce();
    fireEvent.seeking(low);
    expect(hls.resumeBuffering).toHaveBeenCalledTimes(2);
  });

  it("falls back only on a fatal stream error and keeps the new playhead", async () => {
    render(<VideoPlayer href={href} name="clip.mp4" labels={labels} />);
    choose(labels.low);
    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledOnce());
    const low = player();
    fireEvent.loadedMetadata(low);
    low.currentTime = 17;
    fireEvent.play(low);
    const error = hls.on.mock.calls.find(([event]) => event === "error")![1];
    act(() => error("error", { fatal: false }));
    expect(player()).toBe(low);
    act(() => error("error", { fatal: true }));
    expect(hls.destroy).toHaveBeenCalledOnce();
    expect(player()).toHaveAttribute("src", href);
    fireEvent.loadedMetadata(player());
    expect(player().currentTime).toBe(17);
    expect(player().play).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveTextContent(labels.fallback);
    fireEvent.error(player());
    expect(screen.getByRole("alert")).toHaveTextContent(labels.failed);
  });

  it("preserves the original time if HLS is unsupported and prompts when automatic resume is blocked", async () => {
    hls.supported.mockReturnValue(false);
    render(<VideoPlayer href={href} name="clip.mp4" labels={labels} />);
    player().currentTime = 41;
    Object.defineProperty(player(), "paused", { value: false });
    choose(labels.low);
    await screen.findByText(labels.fallback);
    expect(hls.create).not.toHaveBeenCalled();
    vi.mocked(player().play).mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"));
    fireEvent.loadedMetadata(player());
    expect(player().currentTime).toBe(41);
    await screen.findByText(labels.resume);
    fireEvent.playing(player());
    expect(screen.queryByRole("status")).toBeNull();
  });
});
