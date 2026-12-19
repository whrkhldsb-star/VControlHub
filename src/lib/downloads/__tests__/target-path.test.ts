import { describe, expect, it } from "vitest";

import { getDownloadTargetRelativePath, resolveDownloadTargetPath } from "@/lib/downloads/target-path";
import { relativePathFromDownloadTarget } from "@/lib/downloads/helpers";

describe("resolveDownloadTargetPath", () => {
  it("keeps an absolute target when it is inside the storage node basePath", () => {
    expect(resolveDownloadTargetPath("/srv/cloud", "/srv/cloud/movies")).toBe(
      "/srv/cloud/movies",
    );
  });

  it("joins relative targets to the storage node basePath", () => {
    expect(resolveDownloadTargetPath("/srv/cloud", "movies/new")).toBe(
      "/srv/cloud/movies/new",
    );
  });

  it("uses the storage node basePath when the request omits a target", () => {
    expect(resolveDownloadTargetPath("/srv/cloud", "")).toBe("/srv/cloud");
    expect(resolveDownloadTargetPath("/srv/cloud", null)).toBe("/srv/cloud");
  });

  it.each([
    ["/", "Movies\\2026", false, "/Movies/2026"],
    ["/srv/cloud", "Movies\\2026", false, "/srv/cloud/Movies/2026"],
    ["/srv/cloud", "/Movies\\2026", true, "/srv/cloud/Movies/2026"],
  ] as const)("writes the same path the grant and the index see under %s (%s)", (base, input, nodeRelative, expected) => {
    const target = resolveDownloadTargetPath(base, input, { nodeRelative });
    expect(target).toBe(expected);
    expect(getDownloadTargetRelativePath(base, target)).toBe("Movies/2026");
    expect(relativePathFromDownloadTarget(base, target, "film.mp4")).toBe("Movies/2026/film.mp4");
  });

  it("refuses ambiguous stored paths and parent components in either separator style", () => {
    expect(() => getDownloadTargetRelativePath("/srv/cloud", "/srv/cloud/Movies\\2026")).toThrow();
    expect(() => getDownloadTargetRelativePath("C:\\Storage", "/C:\\Storage/C:\\Storage")).toThrow();
    for (const nodeRelative of [true, false]) {
      expect(() => resolveDownloadTargetPath("/srv/cloud", "Movies\\..\\Other", { nodeRelative })).toThrow();
    }
  });

  it("round-trips a drive root prefilled by the download form without adding it twice", () => {
    const root = String.raw`C:\storage\downloads`;
    const target = resolveDownloadTargetPath(root, root);
    expect(target).toBe(resolveDownloadTargetPath(root, "/"));
    expect(getDownloadTargetRelativePath(root, target)).toBe("");
  });

  it.each([
    ["C:\\Storage\\Downloads", "c:\\STORAGE\\downloads\\Films\\Q1"],
    ["C:/Storage/Downloads/", "/C:/Storage/Downloads/Films/Q1"],
    ["/C:/Storage/Downloads", "C:/Storage/Downloads/Films\\Q1"],
    ["C:/Storage/Downloads", "Films\\Q1"],
    ["\\\\nas\\share\\folder", "\\\\NAS\\share\\folder\\Films\\Q1"],
  ])("round-trips a folder appended to %s as %s", (root, requested) => {
    const target = resolveDownloadTargetPath(root, requested);
    expect(getDownloadTargetRelativePath(root, target)).toBe("Films/Q1");
    expect(resolveDownloadTargetPath(root, target)).toBe(target);
    expect(resolveDownloadTargetPath(root, "/Films/Q1", { nodeRelative: true })).toBe(target);
  });

  it("reads stored drive paths written with native separators", () => {
    expect(getDownloadTargetRelativePath("C:/Storage", "/C:\\Storage/Films")).toBe("Films");
    expect(getDownloadTargetRelativePath("C:\\Storage", "/C:/Storage/Films")).toBe("Films");
    expect(relativePathFromDownloadTarget("C:\\Storage", "/C:\\Storage/Films", "movie.mp4")).toBe("Films/movie.mp4");
    expect(relativePathFromDownloadTarget("C:\\Storage", "/D:/Films", "movie.mp4")).toBeNull();
  });

  it("checks Windows drive and share boundaries before resolving the task directory", () => {
    for (const target of ["C:/Storage-old", "D:/Storage", "C:\\Storage\\..\\other", "Movies\\..\\..\\other"]) {
      expect(() => resolveDownloadTargetPath("C:/Storage", target), target).toThrow();
    }
    expect(() => resolveDownloadTargetPath("\\\\nas\\share", "\\\\nas\\other")).toThrow();
    expect(() => resolveDownloadTargetPath("C:/Storage", "C:/Storage", { nodeRelative: true })).toThrow();
    expect(() => resolveDownloadTargetPath("C:/Storage", "/..\\other", { nodeRelative: true })).toThrow();
  });

  it("rejects absolute targets outside the storage node basePath", () => {
    expect(() => resolveDownloadTargetPath("/srv/cloud", "/etc")).toThrow(
      "下载目标路径超出存储节点根目录",
    );
  });

  it("rejects parent traversal outside the storage node basePath", () => {
    expect(() => resolveDownloadTargetPath("/srv/cloud", "../etc")).toThrow(
      "下载目标路径超出存储节点根目录",
    );
    expect(() => resolveDownloadTargetPath("/srv/cloud", "/srv/cloud/../../etc")).toThrow(
      "下载目标路径超出存储节点根目录",
    );
  });

  it("returns the relative path used for storage access checks", () => {
    expect(getDownloadTargetRelativePath("/srv/cloud", "/srv/cloud/movies/new")).toBe("movies/new");
    expect(getDownloadTargetRelativePath("/srv/cloud", "/srv/cloud")).toBe("");
  });
});
