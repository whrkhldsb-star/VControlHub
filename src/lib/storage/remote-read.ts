import { Readable } from "node:stream";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import type { createRemoteStorageClient } from "./agent-file-client";
import type { StorageRange } from "./drivers/types";
import type { WebDavEntry } from "./webdav-client";

/** Use the same revision and full size that the caller used to select the range. */
export async function openRemoteRead(
  client: ReturnType<typeof createRemoteStorageClient>,
  path: string,
  entry: Pick<WebDavEntry, "size" | "etag">,
  range?: StorageRange,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (range && entry.size === null) throw new BusinessError(t("backend.storage.remoteFileCheckFailed"));
  const body = await client.stream(path, range, entry.size ?? undefined, entry.etag);
  const stream = Readable.fromWeb(body as import("node:stream/web").ReadableStream, { signal });
  return { stream, size: entry.size, close: () => stream.destroy() };
}
