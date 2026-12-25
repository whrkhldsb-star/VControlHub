import { describe, expect, it } from "vitest";

import {
  normalizeRemotePath,
  normalizeRemoteRelativePath,
  normalizeRemoteTargetPath,
} from "@/lib/storage/remote-path";

describe("remote path normalization", () => {
  it("treats absolute-looking input as relative to the storage base", () => {
    expect(normalizeRemotePath("/data/file", "/movies/a.mp4")).toBe(
      "/data/file/movies/a.mp4",
    );
    expect(normalizeRemotePath("/data/file", "movies/a.mp4")).toBe(
      "/data/file/movies/a.mp4",
    );
  });

  it("keeps empty or root requests at the base path", () => {
    expect(normalizeRemotePath("/data/file", "")).toBe("/data/file");
    expect(normalizeRemotePath("/data/file", "/")).toBe("/data/file");
  });

  it.each([" public/secret", "public /secret", "public/ secret", "public/secret ", "public/ /secret"])(
    "rejects a padded SFTP name before deriving the ACL or backing path (%j)",
    (input) => {
      expect(() => normalizeRemoteRelativePath(input)).toThrow(/空白|whitespace/);
      expect(() => normalizeRemotePath("/data", input)).toThrow(/空白|whitespace/);
    },
  );

  it("rejects backslash names whose separators would differ from ACL paths", () => {
    expect(() => normalizeRemoteRelativePath("public\\secret")).toThrow();
  });

  it("rejects parent traversal outside the storage base", () => {
    expect(() => normalizeRemotePath("/data/file", "../etc/passwd")).toThrow();
    expect(() => normalizeRemotePath("/data/file", "/../etc/passwd")).toThrow();
  });

  it("returns the canonical relative path used for authorization", () => {
    expect(() => normalizeRemoteRelativePath("/team-a//nested/../file.txt")).toThrow(/\.\./);
    expect(normalizeRemoteRelativePath("/team-a//..notes/file.txt")).toBe("team-a/..notes/file.txt");
    expect(normalizeRemoteRelativePath("/")).toBe("");
    expect(() => normalizeRemoteRelativePath("team-a/../../secret.txt")).toThrow();
  });

  it("requires target operations to address an item under the base", () => {
    expect(() => normalizeRemoteTargetPath("/data/file", "/")).toThrow();
    expect(normalizeRemoteTargetPath("/data/file", "/upload.txt")).toBe(
      "/data/file/upload.txt",
    );
  });

  it("allows paths when basePath is root filesystem /", () => {
    expect(normalizeRemotePath("/", "movies/a.mp4")).toBe("/movies/a.mp4");
    expect(normalizeRemotePath("/", "/movies/a.mp4")).toBe("/movies/a.mp4");
    expect(normalizeRemotePath("/", "")).toBe("/");
    expect(normalizeRemotePath("/", "/")).toBe("/");
    expect(() => normalizeRemotePath("/", "../etc/passwd")).toThrow();
  });

  it("allows : ? * | in names on a Linux host and refuses them on a Windows one", () => {
    expect(normalizeRemotePath("/data/file", "notes: v2?.txt")).toBe("/data/file/notes: v2?.txt");
    // On Windows they are invalid, and "a.txt:hidden" would write into an
    // alternate data stream of a.txt.
    for (const base of ["C:/data", "/C:/data"]) {
      expect(() => normalizeRemotePath(base, "a.txt:hidden")).toThrow(/Windows/);
      expect(() => normalizeRemoteTargetPath(base, "docs/what?.txt")).toThrow(/Windows/);
      expect(normalizeRemotePath(base, "docs/a b.txt")).toBe("/C:/data/docs/a b.txt");
    }
  });
});
