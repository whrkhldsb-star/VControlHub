/** The answer of LIST (list-type=2), read without an XML parser: nothing else the client asks for comes as XML. */
import type { S3ListResult, S3Object } from "./s3-client";

/**
 * XML text content as the string it encodes: a key "old&one.gz" is listed as
 * "old&amp;one.gz", and deleting that literal text removed nothing (a 404
 * counts as done) while retention reported the object deleted.
 */
export function xmlText(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" } as Record<string, string>)[body] ?? entity;
  });
}

export function parseListV2(xml: string): S3ListResult {
  const tag = (name: string): string => {
    const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`);
    return xmlText(re.exec(xml)?.[1]?.trim() ?? "");
  };
  const isTruncated = tag("IsTruncated") === "true";
  const nextContinuationToken = tag("NextContinuationToken") || undefined;
  const objects: S3Object[] = [];
  const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let m: RegExpExecArray | null;
  while ((m = contentsRe.exec(xml)) !== null) {
    const block = m[1] ?? "";
    const key = xmlText(/<Key>([\s\S]*?)<\/Key>/.exec(block)?.[1] ?? "");
    const size = Number(/<Size>([\s\S]*?)<\/Size>/.exec(block)?.[1] ?? 0);
    const lastModified = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block)?.[1] ?? "";
    const etag = xmlText(/<ETag>([\s\S]*?)<\/ETag>/.exec(block)?.[1] ?? "");
    if (key) objects.push({ key, size, lastModified, etag: etag.replace(/"/g, "") });
  }
  return { objects, isTruncated, nextContinuationToken };
}
