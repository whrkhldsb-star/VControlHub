/** AWS Signature V4 for the S3 client: what is signed, and how a key is written into the URL that is signed. */
import { createHash, createHmac } from "node:crypto";

/**
 * AWS SigV4 UriEncode of an object key, once, segment by segment: every byte
 * but A-Z a-z 0-9 - . _ ~ is percent-encoded, "/" separates segments. encodeURI
 * left "?" and "#" alone (they then cut the key off in the URL) and the
 * signer encoded the already-encoded path again, so keys with non-ASCII
 * characters or spaces failed their signature.
 */
export function uriEncodeKey(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function getAmzDate(now: Date): { dateStamp: string; amzDate: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  return { dateStamp, amzDate };
}

function getSigningKey(secret: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmacSha256(`AWS4${secret}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

type SignableRequest = {
  method: string;
  url: URL;
  headers: Record<string, string>;
  bodyHash: string;
  now: Date;
  region: string;
  accessKeyId: string;
};

export function signV4(req: SignableRequest, secretAccessKey: string): { headers: Record<string, string>; authorization: string } {
  const { dateStamp, amzDate } = getAmzDate(req.now);
  const host = req.url.host;
  // Required headers in canonical request (host + x-amz-date + content-sha256, plus any custom amz headers)
  const signedHeaderKeys = ["host", "x-amz-content-sha256", "x-amz-date"];
  const customAmzHeaders: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (lower.startsWith("x-amz-") && !signedHeaderKeys.includes(lower)) {
      signedHeaderKeys.push(lower);
      customAmzHeaders.push([name, value]);
    }
  }
  signedHeaderKeys.sort();
  const canonicalHeaders =
    signedHeaderKeys.map((k) => {
      if (k === "host") return `host:${host}\n`;
      if (k === "x-amz-content-sha256") return `x-amz-content-sha256:${req.bodyHash}\n`;
      if (k === "x-amz-date") return `x-amz-date:${amzDate}\n`;
      const found = customAmzHeaders.find(([n]) => n.toLowerCase() === k);
      const originalName = found ? found[0] : k;
      return `${k}:${req.headers[originalName]?.trim() ?? ""}\n`;
    }).join("");
  const canonicalRequest = [
    req.method,
    // Already UriEncoded once by buildBaseUrl: S3 signs it as sent.
    req.url.pathname,
    // Canonical query string: sort by name, then value
    Array.from(req.url.searchParams.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`)
      .join("&"),
    canonicalHeaders,
    signedHeaderKeys.join(";"),
    req.bodyHash,
  ].join("\n");
  const credentialScope = `${dateStamp}/${req.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const signingKey = getSigningKey(secretAccessKey, dateStamp, req.region, "s3");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${req.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaderKeys.join(";")}, Signature=${signature}`;
  return {
    headers: {
      ...req.headers,
      "x-amz-content-sha256": req.bodyHash,
      "x-amz-date": amzDate,
      authorization,
    },
    authorization,
  };
}
