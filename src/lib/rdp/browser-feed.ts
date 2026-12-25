/**
 * What guacd draws, on its way to one browser: batched into WebSocket messages, and guacd held back while the
 * browser cannot keep up.
 */
import type { Socket } from "node:net";
import { WebSocket } from "ws";
import {
  RDP_BATCH_BYTES, RDP_FRAME_ANSWER_GIVE_UP_MS, RDP_FRAME_LAG_PAUSE_MS, RDP_FRAME_LAG_RESUME_MS, RDP_PAUSE_BYTES,
  RDP_RESUME_BYTES, RDP_RESUME_POLL_MS,
} from "./ws-policy";

export class BrowserFeed {
  /**
   * Frames sent to the browser and not yet answered as drawn, oldest first,
   * and the latest timestamp it answered: it answers each timestamp once, so
   * a frame guacd ends with an answered timestamp is never waited for.
   */
  private readonly undrawn: { timestamp: number; sentAt: number }[] = [];
  private drawnUpTo = -Infinity;
  /**
   * Instructions of one guacd chunk, sent as one WebSocket message: one
   * message per instruction (thousands a second while the screen changes)
   * cost a frame header and Cloudflare's per-message handling each.
   */
  private outbox: string[] = [];
  private outboxBytes = 0;
  private paused = false;
  private resumePoll: ReturnType<typeof setInterval> | undefined;
  private openUntil = 0;

  constructor(private readonly ws: WebSocket, private readonly tunnel: () => Socket | undefined) {}

  /** guacd ended a frame, which the browser answers with the same timestamp once it has drawn it. */
  frameSent(timestamp: number) {
    if (timestamp <= this.drawnUpTo) return;
    this.undrawn.push({ timestamp, sentAt: Date.now() });
    if (this.undrawn.length > 1_000) this.undrawn.shift();
  }

  frameDrawn(timestamp: number) {
    if (timestamp > this.drawnUpTo) this.drawnUpTo = timestamp;
    while (this.undrawn.length && this.undrawn[0]!.timestamp <= this.drawnUpTo) this.undrawn.shift();
    this.resumeIfCaughtUp();
  }

  /** Queue one guacd instruction for the browser; a full batch goes out at once. */
  queue(text: string) {
    this.outbox.push(text); this.outboxBytes += text.length;
    if (this.outboxBytes >= RDP_BATCH_BYTES) this.flush();
  }

  flush() {
    if (!this.outbox.length) return;
    const payload = this.outbox.join("");
    this.outbox = []; this.outboxBytes = 0;
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(payload);
    if (!this.paused && this.holdBack(false)) {
      // A slow browser holds guacd back instead of queueing seconds of frames;
      // guacd then paces itself and Windows sends fewer, newer updates.
      this.paused = true; this.tunnel()?.pause();
      this.resumePoll = setInterval(this.resumeIfCaughtUp, RDP_RESUME_POLL_MS);
    }
  }

  /** For this long guacd is not held back, however far behind the browser is. */
  release(ms: number) {
    this.openUntil = Date.now() + ms;
    this.resumeIfCaughtUp();
  }

  /** The browser is gone or told to go: nothing waits for it any more. */
  stop() {
    clearInterval(this.resumePoll);
    this.resumeIfCaughtUp();
  }

  private frameLagMs() {
    const now = Date.now();
    while (this.undrawn.length && now - this.undrawn[0]!.sentAt > RDP_FRAME_ANSWER_GIVE_UP_MS) this.undrawn.shift();
    return this.undrawn.length ? now - this.undrawn[0]!.sentAt : 0;
  }

  private holdBack(paused: boolean) {
    return this.ws.readyState === WebSocket.OPEN && Date.now() >= this.openUntil &&
      (this.ws.bufferedAmount > (paused ? RDP_RESUME_BYTES : RDP_PAUSE_BYTES) || this.frameLagMs() > (paused ? RDP_FRAME_LAG_RESUME_MS : RDP_FRAME_LAG_PAUSE_MS));
  }

  private resumeIfCaughtUp = () => {
    if (!this.paused || this.holdBack(true)) return;
    clearInterval(this.resumePoll); this.resumePoll = undefined;
    this.paused = false; this.tunnel()?.resume();
  };
}
