import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  backlog: vi.fn(),
  prisma: {
    itsmConnection: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(),
  },
}));
// The database is real when the integration run asks for it, a stand-in otherwise.
vi.mock("@/lib/db", async (load) => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1" ? load() : { prisma: mocks.prisma });
vi.mock("@/lib/logging", async (load) => {
  const actual = await load<typeof import("@/lib/logging")>();
  return {
    ...actual,
    createLogger: (scope: string) => ({
      ...actual.createLogger(scope),
      warn: (message: string, ...rest: unknown[]) => { mocks.warn(scope, message, ...rest); },
    }),
  };
});

const repoFile = (relative: string) => readFileSync(path.resolve(__dirname, "../../../..", relative), "utf8");

beforeEach(() => {
  mocks.warn.mockClear();
});

describe("FR2-P2-3: no download is continued by address and browser name", () => {
  it("has no access-log lookup left to recognise a client by", async () => {
    const accounting = await import("@/lib/share-link/download-accounting");
    expect(Object.keys(accounting)).not.toContain("hasRecentShareDownload");
    const download = repoFile("src/lib/share-link/download.ts");
    expect(download).not.toContain("hasRecentShareDownload");
    // Reaching the limit refuses every request without the pass, a Range request included.
    expect(download).toContain("if (!passCovers && shareDownloadLimitReached(share)) return limitReached();");
  });

  it("opens a file only through a pass signed for that link and that file", async () => {
    const { extendShareViewPass, readShareViewPass } = await import("@/lib/share-link/download-ticket");
    const pass = extendShareViewPass(null, { shareId: "share_1", tokenHash: "hash-a", path: "clip.mp4" }).value;
    expect(readShareViewPass(pass, "hash-a")?.covers("share_1", "clip.mp4")).toBe(true);
    expect(readShareViewPass(pass, "hash-a")?.covers("share_1", "other.mp4")).toBe(false);
    expect(readShareViewPass(pass, "hash-a")?.covers("share_2", "clip.mp4")).toBe(false);
    // Another link's token, a changed payload, or no pass at all.
    expect(readShareViewPass(pass, "hash-b")).toBeNull();
    const [payload, signature] = pass.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")), shareId: "share_2" })).toString("base64url");
    expect(readShareViewPass(`${forged}.${signature}`, "hash-a")).toBeNull();
    expect(readShareViewPass(undefined, "hash-a")).toBeNull();
  });
});
