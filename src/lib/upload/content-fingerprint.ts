const ephemeral = new WeakMap<Blob, string>();
/** A File is an immutable snapshot: resuming a paused upload need not read all of it again. */
const known = new WeakMap<Blob, string>();

export async function mediaUploadResumeKey(file: File, nodeId?: string, path?: string, signal?: AbortSignal) {
  const digest = await uploadContentFingerprint(file, signal);
  return "vcMediaUploadSession:" + JSON.stringify([nodeId, path, file.name, file.size, file.lastModified, digest]);
}

/** Hash every byte before trusting acknowledgements, without buffering an entire upload.
 * WebCrypto has no incremental digest: hash fixed-size leaves, then their ordered hashes. */
export async function uploadContentFingerprint(file: Blob, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!globalThis.crypto?.subtle) {
    // On an insecure origin WebCrypto is unavailable: permit retries of this immutable
    // File instance only. A new selection cannot inherit acknowledgements after reload.
    let key = ephemeral.get(file);
    if (!key) {
      key = "instance:" + Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
      ephemeral.set(file, key);
    }
    return key;
  }
  const before = known.get(file);
  if (before) return before;
  const width = 4 * 1024 * 1024;
  const digests = new Uint8Array(Math.ceil(file.size / width) * 32);
  for (let offset = 0, index = 0; offset < file.size; offset += width, index++) {
    signal?.throwIfAborted();
    const piece = file.slice(offset, offset + width);
    const buffer = typeof piece.arrayBuffer === "function" ? await piece.arrayBuffer() : await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(piece);
    });
    digests.set(new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)), index * 32);
  }
  signal?.throwIfAborted();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", digests)), b => b.toString(16).padStart(2, "0")).join("");
  known.set(file, digest);
  return digest;
}
