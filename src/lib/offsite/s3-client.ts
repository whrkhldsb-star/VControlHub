/**
 * The S3-compatible client of offsite backups (AWS, Cloudflare, Backblaze, MinIO, any endpoint override), signed with
 * AWS Signature V4 on Node's crypto and fetch, without an SDK: PUT of a buffer or a streamed file, HEAD, GET, DELETE
 * and LIST (list-type=2). A file is put whole (no multipart upload), encryption is only the
 * `x-amz-server-side-encryption: AES256` header, and nothing is retried across regions.
 */
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { readResponseTextLimited } from "@/lib/http/response-body";
import { sha256File, verifyRecordedChecksum } from "@/lib/crypto/sha256-file";
import { fetchWithPinnedDns } from "@/lib/security/pinned-fetch";
import { isBlockedS3EndpointHost, normalizeOffsiteEndpoint } from "@/lib/settings/offsite-endpoint";
import { isValidOffsiteBucketName } from "@/lib/settings/offsite-fields";
import { parseListV2, xmlText } from "./s3-listing";
import { sha256Hex, signV4, uriEncodeKey } from "./s3-signature";

/* ── Public types ────────────────────────────────────────── */

export type S3ClientConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Force path-style addressing (MinIO / B2). Defaults to true unless endpoint is AWS. */
  pathStyle?: boolean;
  /** Optional override for fetch (used by tests). */
  fetchImpl?: typeof fetch;
  /** Request timeout in ms; default 30s. */
  timeoutMs?: number;
};

export type S3Object = {
  key: string;
  size: number;
  lastModified: string;
  etag: string;
};

export type S3ListResult = {
  objects: S3Object[];
  isTruncated: boolean;
  nextContinuationToken?: string;
};

export class S3Error extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "S3Error";
  }
}

/* ── URL helpers ─────────────────────────────────────────── */

export function normalizeEndpoint(endpoint: string): string {
  try {
    return normalizeOffsiteEndpoint(endpoint);
  } catch (error) {
    throw new S3Error(error instanceof Error ? error.message : "endpoint must be a valid HTTP(S) URL", 0, "InvalidEndpoint");
  }
}

function isAwsS3(endpoint: string): boolean {
  return /(^|\.)amazonaws\.com$/i.test(new URL(endpoint.startsWith("http") ? endpoint : `https://${endpoint}`).hostname);
}

/** A WHATWG URL folds whole dot segments, even when the dots are percent-encoded. */
export function assertDeletableObjectKey(key: string): void {
  if (!key || !key.isWellFormed() || key.split("/").some((part) => part === "." || part === "..")) {
    throw new S3Error("Object key cannot be represented exactly in a DELETE URL", 0, "InvalidObjectKey");
  }
}

function buildBaseUrl(cfg: S3ClientConfig, key = ""): string {
  const endpoint = normalizeEndpoint(cfg.endpoint);
  const usePathStyle = cfg.pathStyle ?? !isAwsS3(endpoint);
  const keyPart = key ? `/${uriEncodeKey(key)}` : "";
  if (usePathStyle) {
    return `${endpoint}/${cfg.bucket}${keyPart}`;
  }
  // Virtual-hosted style (AWS default): bucket.endpoint/key
  const parsed = new URL(endpoint);
  return `${parsed.protocol}//${cfg.bucket}.${parsed.host}${parsed.pathname.replace(/\/+$/, "")}${keyPart}`;
}

/* ── Client ──────────────────────────────────────────────── */

/**
 * An abort signal whose deadline resets on activity ("connect + idle" budget)
 * instead of running from a fixed start time.
 *
 * `AbortSignal.timeout(ms)` caps the WHOLE request, which kills large
 * streaming uploads that are still making progress. The signal produced here
 * aborts only when nothing has called `noteActivity()` for `timeoutMs` —
 * covering DNS/TCP/TLS (no activity before the first chunk) and a stalled
 * body, while letting a slow but advancing transfer run to completion.
 * `dispose()` must be called once the request settles to drop the timer.
 */
function createIdleTimeoutSignal(timeoutMs: number): {
  signal: AbortSignal;
  noteActivity: () => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disarm = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const arm = () => {
    disarm();
    timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
  };
  arm();
  return {
    signal: controller.signal,
    noteActivity: arm,
    dispose: disarm,
  };
}

function objectMetadata(headers: Headers) {
  // S3 returns the native checksum in base64. The upload's user metadata uses the recorded hex digest.
  const checksum = headers.get("x-amz-checksum-sha256");
  return {
    size: Number(headers.get("content-length") ?? 0),
    etag: (headers.get("etag") ?? "").replace(/"/g, ""),
    contentType: headers.get("content-type") ?? "application/octet-stream",
    lastModified: headers.get("last-modified") ?? "",
    versionId: headers.get("x-amz-version-id"),
    checksumSha256: checksum ? Buffer.from(checksum, "base64").toString("hex") : headers.get("x-amz-meta-sha256"),
  };
}

export class S3Client {
  private readonly cfg: S3ClientConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: S3ClientConfig) {
    if (!config.accessKeyId) throw new S3Error("accessKeyId is required", 0, "InvalidAccessKeyId");
    if (!config.secretAccessKey) throw new S3Error("secretAccessKey is required", 0, "InvalidSecretAccessKey");
    if (!config.bucket) throw new S3Error("bucket is required", 0, "InvalidBucket");
    if (!isValidOffsiteBucketName(config.bucket)) {
      throw new S3Error("bucket name is invalid", 0, "InvalidBucket");
    }
    if (!config.region) throw new S3Error("region is required", 0, "InvalidRegion");
    this.cfg = {
      ...config,
      endpoint: normalizeEndpoint(config.endpoint),
    };
    this.fetchImpl = config.fetchImpl ?? (async (input, init) => {
      const targetUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      if (isBlockedS3EndpointHost(new URL(targetUrl).hostname)) {
        throw new Error("S3 endpoint points to a blocked loopback or metadata address");
      }
      return fetchWithPinnedDns(targetUrl, init ?? {}, {
        allowPrivateAddress: true,
        allowLoopbackAddress: false,
      });
    });
    this.timeoutMs = config.timeoutMs ?? 30_000;
  }

  /** PUT an object (Buffer or string). */
  async putObject(key: string, body: Buffer | string, contentType?: string, externalSignal?: AbortSignal): Promise<{ etag: string; versionId?: string }> {
    externalSignal?.throwIfAborted();
    const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
    const url = this.buildUrl(key, new URLSearchParams());
    const headers: Record<string, string> = {
      "content-length": String(buf.length),
      "content-type": contentType ?? "application/octet-stream",
      "x-amz-server-side-encryption": "AES256",
    };
    const signed = this.sign("PUT", url, headers, buf);
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
    const res = await this.fetchImpl(url.toString(), {
      method: "PUT",
      redirect: "error",
      headers: signed.headers,
      body: new Uint8Array(buf),
      signal,
    });
    await this.assertOk(res, "PUT", key);
    const etag = res.headers.get("etag") ?? "";
    return { etag: etag.replace(/"/g, ""), versionId: res.headers.get("x-amz-version-id") ?? undefined };
  }

  /** PUT a local file without hydrating the complete artifact into memory. */
  async putFile(key: string, filePath: string, contentType?: string, expectedSha256?: string | null, externalSignal?: AbortSignal): Promise<{ etag: string; versionId?: string }> {
    externalSignal?.throwIfAborted();
    const info = await stat(filePath);
    if (!info.isFile()) throw new S3Error("upload source must be a regular file", 0, "InvalidUploadSource");
    const bodyHash = await sha256File(filePath);
    externalSignal?.throwIfAborted();
    verifyRecordedChecksum(bodyHash, expectedSha256);
    const url = this.buildUrl(key, new URLSearchParams());
    const headers: Record<string, string> = {
      "content-length": String(info.size),
      "content-type": contentType ?? "application/octet-stream",
      "x-amz-meta-sha256": bodyHash,
      "x-amz-server-side-encryption": "AES256",
    };
    const signed = this.signWithBodyHash("PUT", url, headers, bodyHash);
    // A total-deadline AbortSignal.timeout() aborts a large streaming upload
    // mid-flight even while it makes steady progress. For the streaming PUT
    // the budget is a connect + idle deadline instead: the clock resets on
    // every body chunk, so a slow-but-advancing upload runs as long as it
    // keeps moving, while a stalled connection still fails in-budget.
    const { signal: idleSignal, noteActivity, dispose } = createIdleTimeoutSignal(this.timeoutMs);
    const signal = externalSignal ? AbortSignal.any([idleSignal, externalSignal]) : idleSignal;
    const body = (
      Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>
    ).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          noteActivity();
          controller.enqueue(chunk);
        },
      }),
    );
    const request = {
      method: "PUT",
      redirect: "error",
      headers: signed.headers,
      body,
      duplex: "half",
      signal,
    } as RequestInit & { duplex: "half" };
    try {
      const res = await this.fetchImpl(url.toString(), request);
      await this.assertOk(res, "PUT", key);
      const etag = res.headers.get("etag") ?? "";
      return { etag: etag.replace(/"/g, ""), versionId: res.headers.get("x-amz-version-id") ?? undefined };
    } finally {
      dispose();
    }
  }

  /** HEAD an object; returns metadata or null if not found. */
  async headObject(key: string, versionId?: string) {
    const url = this.buildUrl(key, new URLSearchParams(versionId ? { versionId } : {}));
    const headers: Record<string, string> = {};
    const signed = this.sign("HEAD", url, headers, Buffer.alloc(0));
    const res = await this.fetchImpl(url.toString(), {
      method: "HEAD",
      redirect: "error",
      headers: signed.headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 404) return null;
    await this.assertOk(res, "HEAD", key);
    return objectMetadata(res.headers);
  }

  /**
   * Return metadata from the GET itself, or null on 404. Cancel a rejected stream to release its idle timer.
   */
  async getObject(key: string, versionId?: string | null) {
    const url = this.buildUrl(key, new URLSearchParams(versionId ? { versionId } : {}));
    const headers: Record<string, string> = {};
    const signed = this.sign("GET", url, headers, Buffer.alloc(0));
    // A total deadline would cut a download that is still moving (a few hundred MB takes longer than the
    // 30 s default): the budget is for connecting and for silence, and every chunk restarts it.
    const { signal, noteActivity, dispose } = createIdleTimeoutSignal(this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method: "GET",
        redirect: "error",
        headers: signed.headers,
        signal,
      });
      if (res.status === 404) { dispose(); return null; }
      await this.assertOk(res, "GET", key);
      if (!res.body) throw new S3Error("GET returned an empty body", res.status, "EmptyBody");
    } catch (error) {
      dispose();
      throw error;
    }
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) { dispose(); controller.close(); return; }
          noteActivity();
          controller.enqueue(value);
        } catch (error) {
          dispose();
          controller.error(error);
        }
      },
      async cancel(reason) {
        dispose();
        await reader.cancel(reason);
      },
    });
    return { body, ...objectMetadata(res.headers) };
  }

  /** DELETE an object. Idempotent (404 is treated as success). */
  async deleteObject(key: string, versionId?: string | null, ifMatch?: string): Promise<"absent" | "hidden" | "deleted"> {
    assertDeletableObjectKey(key);
    const url = this.buildUrl(key, new URLSearchParams(versionId ? { versionId } : {}));
    const headers: Record<string, string> = {};
    if (ifMatch) headers["if-match"] = `"${ifMatch}"`;
    const signed = this.sign("DELETE", url, headers, Buffer.alloc(0));
    const res = await this.fetchImpl(url.toString(), {
      method: "DELETE",
      redirect: "error",
      headers: signed.headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 404) return "absent";
    await this.assertOk(res, "DELETE", key);
    const deletedVersion = res.headers.get("x-amz-version-id");
    if (versionId && deletedVersion && deletedVersion !== versionId) throw new S3Error("Unexpected deleted S3 object version", res.status, "DELETE");
    return !versionId && res.headers.get("x-amz-delete-marker") === "true" ? "hidden" : "deleted";
  }

  /** LIST objects v2 under an optional prefix. */
  async listObjects(prefix = "", maxKeys = 1000, continuationToken?: string): Promise<S3ListResult> {
    const params = new URLSearchParams();
    params.set("list-type", "2");
    if (prefix) params.set("prefix", prefix);
    params.set("max-keys", String(Math.min(Math.max(1, maxKeys), 1000)));
    if (continuationToken) params.set("continuation-token", continuationToken);
    const url = this.buildUrl("", params);
    const headers: Record<string, string> = {};
    const signed = this.sign("GET", url, headers, Buffer.alloc(0));
    const res = await this.fetchImpl(url.toString(), {
      method: "GET",
      redirect: "error",
      headers: signed.headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    await this.assertOk(res, "LIST", prefix);
    const xml = await readResponseTextLimited(res, 5 * 1024 * 1024);
    const page = parseListV2(xml);
    // A non-advancing S3-compatible endpoint would keep the retention worker on one page forever.
    if (page.isTruncated !== Boolean(page.nextContinuationToken) ||
      (continuationToken !== undefined && page.nextContinuationToken === continuationToken)) {
      throw new S3Error("Invalid S3 listing continuation", res.status, "InvalidPagination");
    }
    return page;
  }

  /* ── Internals ──────────────────────────────────────── */

  private buildUrl(key: string, params: URLSearchParams): URL {
    const base = buildBaseUrl(this.cfg, key);
    const url = new URL(base);
    for (const [k, v] of params.entries()) url.searchParams.set(k, v);
    return url;
  }

  private sign(method: string, url: URL, headers: Record<string, string>, body: Buffer): { headers: Record<string, string> } {
    const bodyHash = method === "GET" || method === "HEAD" || method === "DELETE"
      ? sha256Hex("")
      : sha256Hex(body);
    return this.signWithBodyHash(method, url, headers, bodyHash);
  }

  private signWithBodyHash(method: string, url: URL, headers: Record<string, string>, bodyHash: string): { headers: Record<string, string> } {
    // Ensure Host header is present for canonical request
    const merged: Record<string, string> = { ...headers, host: url.host };
    return signV4(
      {
        method,
        url,
        headers: merged,
        bodyHash,
        now: new Date(),
        region: this.cfg.region,
        accessKeyId: this.cfg.accessKeyId,
      },
      this.cfg.secretAccessKey,
    );
  }

  private async assertOk(res: Response, op: string, key: string): Promise<void> {
    if (res.ok) return;
    const text = await readResponseTextLimited(res, 64 * 1024).catch(() => "");
    const requestId = res.headers.get("x-amz-request-id") ?? undefined;
    const codeMatch = /<Code>([^<]+)<\/Code>/.exec(text);
    const msgMatch = /<Message>([^<]+)<\/Message>/.exec(text);
    const code = codeMatch?.[1] ?? "UnknownError";
    const message = msgMatch?.[1] ? xmlText(msgMatch[1]) : (text.slice(0, 200) || `${op} ${key} failed with status ${res.status}`);
    throw new S3Error(`${op} ${key} failed: ${message}`, res.status, code, requestId);
  }
}

/* ── Random helper for dry-run probe key ─────────────────── */

export function randomProbeKey(prefix = "_probe/"): string {
  return `${prefix}${randomBytes(8).toString("hex")}.probe`;
}
