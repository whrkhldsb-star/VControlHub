/** @vitest-environment node */
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * If-Range may only resume a download from a validator that pins the exact bytes. A weak one (a W/ tag, or a
 * representation such as SFTP's size and mtime that is not strong for ranges) answers with the whole file, so a
 * client never splices two versions together.
 */
const mocks = vi.hoisted(() => ({ openRepresentation: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/i18n/service-translations", () => ({ t: (key: string) => key }));
vi.mock("../handler-internals", async (importOriginal) => ({
  ...await importOriginal<typeof import("../handler-internals")>(),
  requireAccess: vi.fn(async () => undefined),
  loadNode: vi.fn(async () => ({ id: "n1", name: "files", driver: "SFTP", basePath: "/srv/files" })),
  findEntry: vi.fn(async () => ({ id: "f1", name: "a.bin", relativePath: "a.bin", entryType: "FILE", mimeType: "application/octet-stream" })),
}));
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage")>(),
  assertNotRecycled: vi.fn(async () => undefined),
}));
vi.mock("../representation", async (importOriginal) => ({
  ...await importOriginal<typeof import("../representation")>(),
  openRepresentation: mocks.openRepresentation,
}));

const { handleWebDavGetHead } = await import("../handler");

const bytes = Buffer.from("0123456789");
const lastModified = new Date("2026-12-01T08:00:00Z");

function serve(representation: { etag: string; strongForRange?: boolean }) {
  mocks.openRepresentation.mockResolvedValue({
    size: bytes.length, lastModified, close: vi.fn(async () => undefined), ...representation,
    stream: async (range?: { start: number; end: number }) => Readable.from([bytes.subarray(range?.start ?? 0, (range?.end ?? bytes.length - 1) + 1)]),
  });
}

async function get(ifRange: string) {
  const response = await handleWebDavGetHead({
    session: { userId: "u1", username: "alice", roles: ["operator"], currentTeamId: "team_a" } as never,
    storageNodeId: "n1",
    relativePath: "a.bin",
    requestUrl: new URL("https://hub.example/api/webdav/n1/a.bin"),
    rangeHeader: "bytes=2-4",
    ifRange,
  }, "GET");
  return { status: response.status, contentRange: response.headers.get("Content-Range"), body: await response.text() };
}

describe("WebDAV If-Range", () => {
  beforeEach(() => vi.clearAllMocks());

  it("resumes from a strong tag that still matches", async () => {
    serve({ etag: '"v2"', strongForRange: true });
    expect(await get('"v2"')).toEqual({ status: 206, contentRange: "bytes 2-4/10", body: "234" });
  });

  it("resumes from the Last-Modified date of a representation that is strong for ranges", async () => {
    serve({ etag: '"v2"', strongForRange: true });
    expect(await get(lastModified.toUTCString())).toEqual({ status: 206, contentRange: "bytes 2-4/10", body: "234" });
  });

  it("sends the whole file for a validator of an older version", async () => {
    serve({ etag: '"v2"', strongForRange: true });
    expect(await get('"v1"')).toEqual({ status: 200, contentRange: null, body: "0123456789" });
  });

  it("sends the whole file when the representation is not strong for ranges, even for its own tag or date", async () => {
    serve({ etag: '"1:0"', strongForRange: false });
    expect(await get('"1:0"')).toEqual({ status: 200, contentRange: null, body: "0123456789" });
    expect(await get(lastModified.toUTCString())).toEqual({ status: 200, contentRange: null, body: "0123456789" });
  });

  it("sends the whole file for a weak tag", async () => {
    serve({ etag: 'W/"v2"' });
    expect(await get('W/"v2"')).toEqual({ status: 200, contentRange: null, body: "0123456789" });
  });
});
