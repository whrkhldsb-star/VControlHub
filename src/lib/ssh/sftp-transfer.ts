import { PassThrough, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Client, SFTPWrapper, Stats } from "ssh2";
import { openSftpChannel, sftpDeadline, SftpTimeoutError, timedSftpRequest } from "./sftp-operations";
import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "./sftp-timeout";

export class SftpNotFileError extends Error {}

/** Own the dedicated client from entry through stream completion, including failed or cancelled opens. */
export async function openSftpRead(client: Client, path: string, signal?: AbortSignal) {
  let channel: SFTPWrapper | undefined;
  let handle: Buffer | undefined;
  let stream: Readable | undefined;
  let output: PassThrough | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    try {
      output?.destroy();
      if (stream) stream.destroy();
      else if (handle) channel?.close(handle, () => {});
    } finally {
      try { channel?.end(); } finally { client.end(); }
    }
  };
  try {
    const sftp = await openSftpChannel(client, signal);
    channel = sftp;
    const file = await timedSftpRequest<Buffer>(done => sftp.open(path, "r", done), signal);
    handle = file;
    const stats = await timedSftpRequest<Stats>(done => sftp.fstat(file, done), signal);
    signal?.throwIfAborted();
    if (!stats.isFile()) throw new SftpNotFileError("Invalid SFTP file");
    if (!Number.isSafeInteger(stats.size) || stats.size < 0) throw new Error("Invalid SFTP file size");
    signal?.addEventListener("abort", close, { once: true });
    return {
      stats, close,
      read(range?: { start: number; end: number }) {
        try {
          signal?.throwIfAborted();
          stream = sftp.createReadStream(path, { ...range, handle: file }) as Readable;
          // ssh2's destroy waits for the remote CLOSE acknowledgement. Let the consumer
          // tear down the transport even when that acknowledgement never arrives.
          const relay = new PassThrough();
          output = relay;
          relay.once("close", close);
          relay.on("error", close);
          // ssh2 can emit separate READ and CLOSE errors during channel teardown.
          stream.on("error", error => {
            if (!relay.destroyed) relay.destroy(error);
          });
          stream.once("close", () => {
            if (!stream?.readableEnded) relay.destroy(new Error("SFTP stream closed before end"));
          });
          return stream.pipe(relay);
        } catch (error) {
          close();
          throw error;
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

/** A stalled channel may never acknowledge an unlink. Send it before closing without delaying cancellation. */
export async function discardSftpStage(sftp: SFTPWrapper, path: string, failure: unknown, signal?: AbortSignal) {
  try {
    if (signal?.aborted || failure instanceof SftpTimeoutError) {
      sftp.unlink(path, () => {});
      return;
    }
    await timedSftpRequest<void>(done => sftp.unlink(path, done));
  } catch {
    // Preserve the transfer failure if the server has already closed the channel.
  }
}

/** A stalled remote read, write or final acknowledgement must release both pipeline ends. */
export async function sftpPipeline(source: Readable, destination: Writable, signal?: AbortSignal) {
  let onProgress: (() => void) | undefined;
  try {
    await sftpDeadline(progress => {
      onProgress = progress;
      const transfer = pipeline(source, destination, { signal });
      source.on("data", progress);
      return transfer;
    }, signal, SFTP_TRANSFER_IDLE_TIMEOUT_MS);
  } catch (error) {
    source.destroy();
    destination.destroy();
    throw error;
  } finally {
    if (onProgress) source.off("data", onProgress);
  }
}
