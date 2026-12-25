import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { buildStorageStreamHeaders, parseStorageRange, storageStreamResponse } from "../streaming";

describe("storage streaming helpers", () => {
  it("rejects a range with neither endpoint", () => {
    expect(parseStorageRange("bytes=-", 12)).toMatchObject({ status: 416 });
  });

  it("keeps the sandbox on a type that only starts like a PDF", () => {
    // Browsers go by the last type in a list: "application/pdf, text/html" renders as HTML.
    const range = { start: 0, end: 9, status: 200 as const };
    for (const contentType of ["application/pdf, text/html", "application/pdfx", "application/pdf,text/html;charset=utf-8"]) {
      const headers = buildStorageStreamHeaders({ fileName: "x.pdf", fileSize: 10, contentType, download: false, range });
      expect(headers.get("content-security-policy")).toBe("sandbox");
    }
    const parameterised = buildStorageStreamHeaders({ fileName: "x.pdf", fileSize: 10, contentType: "Application/PDF; name=x.pdf", download: false, range });
    expect(parameterised.get("content-security-policy")).toBeNull();
  });

  it("keeps full downloads as 200 responses with byte support headers", () => {
    const range = parseStorageRange(null, 1024);
    expect(range).toEqual({ start: 0, end: 1023, status: 200 });
    if (range instanceof Response) throw new Error("expected range spec");

    const headers = buildStorageStreamHeaders({
      fileName: "demo.txt",
      fileSize: 1024,
      contentType: "text/plain; charset=utf-8",
      download: false,
      range,
    });

    expect(headers.get("accept-ranges")).toBe("bytes");
    expect(headers.get("content-length")).toBe("1024");
    expect(headers.get("content-range")).toBeNull();
    expect(headers.get("content-disposition")).toContain("inline");
    // Inline responses must neutralise stored XSS from user file bytes.
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("content-security-policy")).toBe("sandbox");
  });

  it("omits the sandbox CSP on attachment downloads but keeps nosniff", () => {
    const range = parseStorageRange(null, 512);
    if (range instanceof Response) throw new Error("expected range spec");
    const headers = buildStorageStreamHeaders({
      fileName: "evil.svg",
      fileSize: 512,
      contentType: "image/svg+xml",
      download: true,
      range,
    });
    expect(headers.get("content-disposition")).toContain("attachment");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("content-security-policy")).toBeNull();
  });

  it("lets an inline PDF through without the sandbox CSP, so the browser's PDF viewer can show it", () => {
    // A sandboxed document blocks the PDF viewer: the preview page's frame stayed empty.
    const range = parseStorageRange(null, 2048);
    if (range instanceof Response) throw new Error("expected range spec");
    const pdf = buildStorageStreamHeaders({ fileName: "report.pdf", fileSize: 2048, contentType: "application/pdf", download: false, range });
    expect(pdf.get("content-security-policy")).toBeNull();
    expect(pdf.get("x-content-type-options")).toBe("nosniff");
    // Anything else inline keeps it, including an HTML page that merely has a PDF name.
    const html = buildStorageStreamHeaders({ fileName: "report.pdf", fileSize: 2048, contentType: "text/html", download: false, range });
    expect(html.get("content-security-policy")).toBe("sandbox");
  });

  it("parses explicit and suffix byte ranges", () => {
    expect(parseStorageRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19, status: 206 });
    expect(parseStorageRange("bytes=95-", 100)).toEqual({ start: 95, end: 99, status: 206 });
    expect(parseStorageRange("bytes=-5", 100)).toEqual({ start: 95, end: 99, status: 206 });
  });

  it("returns 416 for invalid or zero-byte range requests", () => {
    const invalid = parseStorageRange("bytes=100-200", 100);
    expect(invalid).toBeInstanceOf(Response);
    expect((invalid as Response).status).toBe(416);
    expect((invalid as Response).headers.get("content-range")).toBe("bytes */100");

    const empty = parseStorageRange("bytes=0-1", 0);
    expect(empty).toBeInstanceOf(Response);
    expect((empty as Response).headers.get("content-range")).toBe("bytes */0");
  });

  it("builds 206 responses from node streams", () => {
    const response = storageStreamResponse({
      stream: Readable.from([Buffer.from("hello")]),
      fileName: "片段.mp4",
      fileSize: 100,
      contentType: "video/mp4",
      download: true,
      range: { start: 10, end: 14, status: 206 },
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 10-14/100");
    expect(response.headers.get("content-length")).toBe("5");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("content-disposition")).toContain("filename*=UTF-8''");
  });
});
