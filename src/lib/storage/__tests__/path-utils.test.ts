import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import {
  getPathName,
  isSafeArchiveEntryPath,
  isWindowsStorageBasePath,
  joinStoragePath,
  normalizeStorageRelativePath,
  normalizeStorageTargetDirectory,
  sanitizeArchiveEntries,
  resolveStoragePathWithinBase,
  expandStorageBasePath,
  localBasePathBelongsToTenant,
  tenantStorageBasePath,
} from "../path-utils";

describe("storage path utils", () => {
  it("serializes tenant roots portably on Linux and Windows", () => {
    expect(tenantStorageBasePath("team-a", "storage")).toBe("storage/teams/team-a");
    expect(tenantStorageBasePath("team-a", "C:\\VControlHub\\storage")).toBe(
      "C:/VControlHub/storage/teams/team-a",
    );
    expect(tenantStorageBasePath("team-a", "\\\\fileserver\\vcontrolhub")).toBe(
      "//fileserver/vcontrolhub/teams/team-a",
    );
  });

  it("normalizes safe relative paths consistently", () => {
    expect(normalizeStorageRelativePath("team-a//docs/报告.pdf")).toEqual({ ok: true, path: "team-a/docs/报告.pdf" });
    expect(normalizeStorageRelativePath("team-a\\docs\\a.txt")).toEqual({ ok: true, path: "team-a/docs/a.txt" });
    expect(normalizeStorageTargetDirectory(".")).toEqual({ ok: true, path: "" });
    expect(normalizeStorageTargetDirectory(" /team-a//docs ").ok).toBe(false);
  });

  it("rejects traversal, absolute-looking roots and control chars", () => {
    for (const value of [
      "../secret.txt",
      "team/../../secret.txt",
      "/etc/passwd",
      "team\u0000/a.txt",
      "team/a\u001fb.txt",
    ]) {
      expect(normalizeStorageRelativePath(value).ok).toBe(false);
    }
  });

  it("allows the characters Windows refuses, except where this process's files are on Windows", () => {
    // Ordinary Linux names: refusing them left such files out of local sync
    // and out of reach. Every shell use quotes the path as one word.
    const names = ["team/notes: v2.txt", "team/a?.txt", "team/a*b", 'team/"quoted"', "team/<tag>", "team/a|b"];
    for (const value of names) {
      expect(normalizeStorageRelativePath(value)).toEqual(
        process.platform === "win32" ? { ok: false, reason: expect.stringContaining("Windows") } : { ok: true, path: value },
      );
    }
  });

  it("knows a storage root on a Windows host", () => {
    for (const base of ["C:/data", "/C:/data", "c:\\data", "D:"]) expect(isWindowsStorageBasePath(base)).toBe(true);
    for (const base of ["/data", "/srv/C:/data", "data", "/"]) expect(isWindowsStorageBasePath(base)).toBe(false);
  });

  it("rejects Win32 aliases at any depth without changing Linux names", () => {
    for (const name of ["docs/report.", "NUL.txt", "dir/Com¹.log", "aux /child"]) {
      expect(normalizeStorageTargetDirectory(name, true).ok).toBe(false);
    }
    for (const name of ["docs/report.", "NUL.txt"]) expect(normalizeStorageTargetDirectory(name, false).ok).toBe(true);
    expect(normalizeStorageTargetDirectory("auxiliary/com10.log", true).ok).toBe(true);
  });

  it("limits a path by its bytes, since the unique index entry holds 2704 at most", () => {
    // 900 Chinese characters are 2700 bytes: far under the 4096-character limit, but the index write failed.
    const folder = "长".repeat(80);
    const long = [folder, folder, folder, folder, folder, folder, folder, folder, folder, folder].join("/");
    expect(withApiCopyLocale("en", () => normalizeStorageRelativePath(long))).toEqual({ ok: false, reason: "Path is too long" });
    expect(normalizeStorageRelativePath([folder, folder, folder].join("/")).ok).toBe(true);
  });

  it("words a refusal in the language of the request", () => {
    // The reasons were English literals, and about forty callers show them to the user as they are.
    const refusals: Array<[() => { ok: boolean; reason?: string }, string, string]> = [
      [() => normalizeStorageRelativePath("docs /a"), "Path segments cannot start or end with whitespace", "路径中的名称首尾不能有空白字符"],
      [() => normalizeStorageRelativePath(""), "Path cannot be empty", "路径不能为空"],
      [() => normalizeStorageRelativePath("/etc/passwd"), "Path must be a relative path", "路径必须是相对路径"],
      [() => normalizeStorageRelativePath("a/../b"), "Path must not contain . or ..", "路径不能包含 . 或 .."],
      [() => normalizeStorageRelativePath(`a/${"n".repeat(256)}`), "Path segment is too long", "路径中有名称超过 255 字节"],
      [() => normalizeStorageRelativePath("a/b\u0001c"), "Path contains illegal characters", "路径包含不允许的字符"],
      [() => joinStoragePath("docs", ""), "Name cannot be empty", "名称不能为空"],
      [() => joinStoragePath("docs", "a/b"), "Name must not contain path separators", "名称不能包含路径分隔符"],
    ];
    for (const [refuse, english, chinese] of refusals) {
      expect(withApiCopyLocale("en", refuse)).toEqual({ ok: false, reason: english });
      expect(withApiCopyLocale("zh", refuse)).toEqual({ ok: false, reason: chinese });
      // No request (a worker): Chinese, as the rest of the backend copy.
      expect(refuse()).toEqual({ ok: false, reason: chinese });
    }
  });

  it("rejects empty target file path but allows empty target directory", () => {
    expect(normalizeStorageRelativePath(" ").ok).toBe(false);
    expect(normalizeStorageTargetDirectory("").ok).toBe(true);
    expect(normalizeStorageTargetDirectory(" ").ok).toBe(false);
  });

  it("joins directories and names without allowing unsafe names", () => {
    expect(joinStoragePath("team-a/docs", "a.txt")).toEqual({ ok: true, path: "team-a/docs/a.txt" });
    expect(joinStoragePath("", "a.txt")).toEqual({ ok: true, path: "a.txt" });
    expect(joinStoragePath("team-a", "../a.txt").ok).toBe(false);
    expect(joinStoragePath("team-a", "a/b.txt").ok).toBe(false);
    expect(joinStoragePath("team-a", "v2: draft.txt").ok).toBe(process.platform !== "win32");
  });

  it("extracts safe names from normalized paths", () => {
    expect(getPathName("team-a/docs/a.txt")).toBe("a.txt");
    expect(getPathName("a.txt")).toBe("a.txt");
  });

  it("keeps entries whose own name starts with two dots inside the root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vch-dotdot-"));
    try {
      const resolved = resolveStoragePathWithinBase(root, "..cache/index.bin");
      expect(resolved.ok).toBe(true);
      if (resolved.ok) expect(resolved.path).toBe(path.join(root, "..cache", "index.bin"));
      expect(resolveStoragePathWithinBase(root, "../outside").ok).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves paths only inside the configured storage root", () => {
    const resolved = resolveStoragePathWithinBase("/srv/storage", "team-a/docs/a.txt");
    expect(resolved).toEqual({ ok: true, path: path.resolve("/srv/storage", "team-a/docs/a.txt") });
    expect(resolveStoragePathWithinBase("/srv/storage", "../secret.png").ok).toBe(false);
    expect(resolveStoragePathWithinBase("/srv/storage", "/etc/passwd").ok).toBe(false);
  });

  it("rejects existing symlinks that escape the configured storage root", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-path-test-"));
    const storageRoot = path.join(tempDir, "storage");
    const outsideRoot = path.join(tempDir, "outside");
    try {
      await mkdir(storageRoot);
      await mkdir(outsideRoot);
      await writeFile(path.join(outsideRoot, "secret.txt"), "secret");
      await symlink(outsideRoot, path.join(storageRoot, "escape"), process.platform === "win32" ? "junction" : "dir");

      expect(
        resolveStoragePathWithinBase(storageRoot, "escape/secret.txt").ok,
      ).toBe(false);
      expect(
        resolveStoragePathWithinBase(storageRoot, "escape/new.txt").ok,
      ).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps tenant-managed local nodes inside their own directory", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "vch-tenant-storage-"));
    const storageRoot = path.join(tempDir, "storage");
    try {
      const teamRoot = tenantStorageBasePath("team-a", storageRoot);
      expect(localBasePathBelongsToTenant(path.join(teamRoot, "photos"), "team-a", storageRoot)).toBe(true);
      expect(localBasePathBelongsToTenant(tenantStorageBasePath("team-b", storageRoot), "team-a", storageRoot)).toBe(false);
      expect(localBasePathBelongsToTenant(path.join(teamRoot, "..", "team-b"), "team-a", storageRoot)).toBe(false);
      await mkdir(teamRoot, { recursive: true });
      await symlink(tempDir, path.join(teamRoot, "escape"), process.platform === "win32" ? "junction" : "dir");
      expect(localBasePathBelongsToTenant(path.join(teamRoot, "escape", "secret"), "team-a", storageRoot)).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("expands portable app slug placeholders before resolving local storage roots", () => {
    const previousSlug = process.env.APP_SLUG;
    process.env.APP_SLUG = "vcontrolhub";
    try {
      expect(expandStorageBasePath("/var/lib/${APP_SLUG:-vcontrolhub}/storage")).toBe(
        "/var/lib/vcontrolhub/storage",
      );
      expect(resolveStoragePathWithinBase(
        "/var/lib/${APP_SLUG:-vcontrolhub}/storage",
        "uploads/a.txt",
      )).toEqual({ ok: true, path: path.resolve("/var/lib/vcontrolhub/storage", "uploads/a.txt") });
    } finally {
      if (previousSlug === undefined) {
        delete process.env.APP_SLUG;
      } else {
        process.env.APP_SLUG = previousSlug;
      }
    }
  });

  it("detects archive entries that could escape during extraction", () => {
    expect(isSafeArchiveEntryPath("folder/photo.png")).toBe(true);
    expect(isSafeArchiveEntryPath("../secret.txt")).toBe(false);
    expect(isSafeArchiveEntryPath("folder/../../secret.txt")).toBe(false);
    expect(isSafeArchiveEntryPath("/absolute.txt")).toBe(false);
    expect(isSafeArchiveEntryPath("C:/Windows/system.ini")).toBe(false);
    expect(isSafeArchiveEntryPath("folder\\..\\secret.txt")).toBe(false);
    // A colon is an ordinary character on POSIX ("10:30.log"), as extraction treats it (A4-20).
    expect(isSafeArchiveEntryPath("folder/file:ads.txt")).toBe(true);
    expect(isSafeArchiveEntryPath("D:\\secret.txt")).toBe(false);
    expect(isSafeArchiveEntryPath("folder/./photo.png")).toBe(true);
    expect(isSafeArchiveEntryPath("folder/../../secret.txt")).toBe(false);
    expect(isSafeArchiveEntryPath(`folder/${"a".repeat(256)}.txt`)).toBe(false);
    expect(isSafeArchiveEntryPath("folder/bad\u0000name.txt")).toBe(false);
  });

  it("filters unsafe archive entries before returning them to clients", () => {
    const entries = sanitizeArchiveEntries([
      { name: "folder/photo.png", size: 1 },
      { name: "../secret.txt", size: 2 },
      { name: "folder/../../escape.txt", size: 3 },
      { name: "C:/Windows/system.ini", size: 4 },
    ]);

    expect(entries).toEqual([{ name: "folder/photo.png", size: 1 }]);
  });
});

describe("name length is counted in UTF-8 bytes", () => {
  it("allows 255 bytes and refuses 256, however many characters that is", () => {
    // The filesystem limit is 255 bytes: 85 Chinese characters fit, 86 do not, though both are well under 255 characters.
    expect(normalizeStorageRelativePath(`${"长".repeat(85)}`).ok).toBe(true);
    expect(normalizeStorageRelativePath(`${"长".repeat(86)}`).ok).toBe(false);
    expect(normalizeStorageRelativePath("a".repeat(255)).ok).toBe(true);
    expect(normalizeStorageRelativePath("a".repeat(256)).ok).toBe(false);
    expect(normalizeStorageRelativePath(`docs/${"长".repeat(86)}/x.txt`).ok).toBe(false);
  });
});
