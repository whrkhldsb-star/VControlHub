import { describe, expect, it } from "vitest";
import { fileOperationSchema } from "../operation-schema";

import {
  archiveListQuerySchema,
  listFilesQuerySchema,
  readListFilesAddress,
  saveEditableFileBodySchema,
} from "@/lib/files/schema";

describe("files schema", () => {
  it("accepts nested destinations beyond 512 characters up to the storage path ceiling", () => {
    const copy = { requestId: "89d25d27-5d36-4f9d-9350-c43fdd125114", action: "copy", fileEntryIds: ["f"] };
    const path = Array(12).fill("x".repeat(60)).join("/");
    expect(fileOperationSchema.parse({ ...copy, targetDir: path }).targetDir).toBe(path);
    expect(fileOperationSchema.safeParse({ ...copy, targetDir: path.repeat(3) }).success).toBe(false);
  });

  describe("archiveListQuerySchema", () => {
    it("defaults driver to LOCAL and name to 'archive' when nodeId is provided", () => {
      const parsed = archiveListQuerySchema.parse({ nodeId: "node_1" });
      expect(parsed.driver).toBe("LOCAL");
      expect(parsed.name).toBe("archive");
      expect(parsed.nodeId).toBe("node_1");
    });

    it("rejects missing nodeId", () => {
      const result = archiveListQuerySchema.safeParse({});
      expect(result.success).toBe(false);
    });

    it("rejects empty nodeId", () => {
      const result = archiveListQuerySchema.safeParse({ nodeId: "   " });
      expect(result.success).toBe(false);
    });

    it("accepts an explicit SFTP driver (route rejects with 400)", () => {
      const parsed = archiveListQuerySchema.parse({
        driver: "SFTP",
        nodeId: "node_1",
        relativePath: "/srv/archive.zip",
        name: "snapshot",
      });
      expect(parsed.driver).toBe("SFTP");
      expect(parsed.nodeId).toBe("node_1");
      expect(parsed.relativePath).toBe("/srv/archive.zip");
      expect(parsed.name).toBe("snapshot");
    });

    it("takes the driver the page names as it is: the route goes by the stored node (S3-P2-4)", () => {
      // WEBDAV and AGENT used to fail here with the raw enum error instead of the route's own answer.
      for (const driver of ["WEBDAV", "AGENT", "NFS"]) {
        const result = archiveListQuerySchema.safeParse({ driver, nodeId: "node_1" });
        expect(result.success).toBe(true);
      }
      expect(archiveListQuerySchema.safeParse({ driver: "x".repeat(33), nodeId: "node_1" }).success).toBe(false);
    });

    it("keeps the path verbatim for storage validation while trimming display and ID fields", () => {
      const parsed = archiveListQuerySchema.parse({
        nodeId: "  node_1  ",
        relativePath: "  /srv/archive.zip  ",
        name: "  snapshot  ",
      });
      expect(parsed.nodeId).toBe("node_1");
      expect(parsed.relativePath).toBe("  /srv/archive.zip  ");
      expect(parsed.name).toBe("snapshot");
    });

    it("rejects an empty name when explicitly provided", () => {
      const result = archiveListQuerySchema.safeParse({ name: "", nodeId: "node_1" });
      expect(result.success).toBe(false);
    });
  });

  describe("listFilesQuerySchema", () => {
    it("defaults scope to 'current' and omits path / q / nodeId", () => {
      const parsed = listFilesQuerySchema.parse({});
      expect(parsed.scope).toBe("current");
      expect(parsed.path).toBeUndefined();
      expect(parsed.q).toBeUndefined();
      expect(parsed.nodeId).toBeUndefined();
    });

    it("accepts an explicit path / q / scope / nodeId combination", () => {
      const parsed = listFilesQuerySchema.parse({
        path: "/srv/whrkhldsb",
        q: "docker",
        scope: "all",
        nodeId: "node_1",
      });
      expect(parsed.path).toBe("/srv/whrkhldsb");
      expect(parsed.q).toBe("docker");
      expect(parsed.scope).toBe("all");
      expect(parsed.nodeId).toBe("node_1");
    });

    it("rejects a path shorter than 1 character when provided", () => {
      const result = listFilesQuerySchema.safeParse({ path: "" });
      expect(result.success).toBe(false);
    });

    it("rejects an unknown scope", () => {
      const result = listFilesQuerySchema.safeParse({ scope: "recursive" });
      expect(result.success).toBe(false);
    });
  });

  describe("readListFilesAddress", () => {
    it("reads a well-formed address as the API schema does", () => {
      const address = { path: "docs/2026", q: "report", scope: "all", nodeId: "node_1", page: "3", pageSize: "50", sort: "updated", direction: "desc", sync: "0" };
      expect(readListFilesAddress(address)).toEqual(listFilesQuerySchema.parse(address));
      expect(readListFilesAddress({})).toEqual(listFilesQuerySchema.parse({}));
    });

    it("drops what does not parse and keeps the rest", () => {
      // A hand-edited or outdated link: the page answered with its error screen instead of the drive.
      expect(readListFilesAddress({ nodeId: "node_1", path: "", page: "0", sort: "newest", direction: "up", scope: "recursive", sync: "yes", pageSize: "5000" }))
        .toEqual({ nodeId: "node_1", scope: "current", page: 1, pageSize: 100, sort: "name", direction: "asc", sync: "1" });
      expect(readListFilesAddress({ path: "docs", page: "abc" })).toMatchObject({ path: "docs", page: 1 });
      expect(readListFilesAddress({ q: "x".repeat(201), path: "docs" })).toMatchObject({ path: "docs" });
      expect(readListFilesAddress({ q: "x".repeat(201) }).q).toBeUndefined();
    });

    it("takes the first of a parameter given twice", () => {
      expect(readListFilesAddress({ path: ["docs", "other"], page: ["2", "9"] })).toMatchObject({ path: "docs", page: 2 });
    });
  });

  describe("saveEditableFileBodySchema", () => {
    it("accepts a fresh draft with only content", () => {
      const parsed = saveEditableFileBodySchema.parse({
        content: "hello world",
      });
      expect(parsed.content).toBe("hello world");
      expect(parsed.expectedUpdatedAt).toBeUndefined();
      expect(parsed.expectedLastModifiedMs).toBeUndefined();
    });

    it("accepts optimistic-concurrency tokens", () => {
      const parsed = saveEditableFileBodySchema.parse({
        content: "v2",
        expectedUpdatedAt: "2026-06-16T08:00:00.000Z",
        expectedLastModifiedMs: 1718528400000,
      });
      expect(parsed.expectedUpdatedAt).toBe("2026-06-16T08:00:00.000Z");
      expect(parsed.expectedLastModifiedMs).toBe(1718528400000);
    });

    it("rejects content over 512 KB", () => {
      const result = saveEditableFileBodySchema.safeParse({
        content: "x".repeat(512 * 1024 + 1),
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.message).toMatch(/512 KB/);
      }
    });

    it("accepts content exactly at the 512 KB limit", () => {
      const result = saveEditableFileBodySchema.safeParse({
        content: "x".repeat(512 * 1024),
      });
      expect(result.success).toBe(true);
    });

    it("rejects a non-ISO expectedUpdatedAt", () => {
      const result = saveEditableFileBodySchema.safeParse({
        content: "v2",
        expectedUpdatedAt: "yesterday",
      });
      expect(result.success).toBe(false);
    });

    it("rejects a negative expectedLastModifiedMs", () => {
      const result = saveEditableFileBodySchema.safeParse({
        content: "v2",
        expectedLastModifiedMs: -1,
      });
      expect(result.success).toBe(false);
    });
  });
});
