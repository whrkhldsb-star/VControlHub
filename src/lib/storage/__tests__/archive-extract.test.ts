import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ArchiveExtractError,
  archiveBaseName,
  archiveKindOf,
  extractArchive,
  listArchive,
  normalizeMemberPath,
  planExtraction,
  type ArchiveKind,
} from "../archive-extract";
import { readZipEntries } from "../zip-reader";
import { tarFixture, zipFixture } from "./archive-fixtures";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "vch-archive-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(name: string, bytes: Buffer) {
  const file = path.join(dir, name);
  await writeFile(file, bytes);
  return file;
}

async function extract(name: string, bytes: Buffer, kind: ArchiveKind) {
  const file = await write(name, bytes);
  const plan = await planExtraction(file, kind);
  return extractArchive({ filePath: file, kind, archiveName: name, parentDir: dir, plan });
}

async function tree(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    out.push(path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/") + (entry.isDirectory() ? "/" : ""));
  }
  return out.sort();
}

describe("archive names", () => {
  it("knows the formats it reads and the folder they extract into", () => {
    expect(archiveKindOf("a.ZIP")).toBe("zip");
    expect(archiveKindOf("lib.jar")).toBe("zip");
    expect(archiveKindOf("site.tar.gz")).toBe("tar.gz");
    expect(archiveKindOf("site.tgz")).toBe("tar.gz");
    expect(archiveKindOf("site.tar")).toBe("tar");
    expect(archiveKindOf("notes.gz")).toBeNull();
    expect(archiveKindOf("x.7z")).toBeNull();
    expect(archiveBaseName("photos-2026.tar.gz")).toBe("photos-2026");
    expect(archiveBaseName(".zip")).toBe("archive");
  });

  it("keeps member paths inside the extraction root", () => {
    expect(normalizeMemberPath("./a/b.txt")).toBe("a/b.txt");
    expect(normalizeMemberPath("/etc/passwd")).toBe("etc/passwd");
    expect(normalizeMemberPath("dir\\file.txt")).toBe("dir/file.txt");
    expect(normalizeMemberPath("./")).toBeNull();
    for (const unsafe of ["../evil", "a/../../evil", "C:/Windows/x", "a\0b", "a/\u0007b"]) {
      expect(() => normalizeMemberPath(unsafe), unsafe).toThrow(ArchiveExtractError);
    }
    expect(() => normalizeMemberPath(Array(9).fill("界".repeat(80)).join("/"))).toThrow(ArchiveExtractError);
  });
});

describe("listing", () => {
  it("lists a ZIP with UTF-8 names, folders and sizes (unzip -l listed it as empty)", async () => {
    const file = await write("bundle.zip", zipFixture([
      { name: "报告/", directory: true },
      { name: "报告/年度总结.txt", data: "hello", deflate: true },
      { name: "readme.md", data: "# hi" },
    ]));
    expect(await listArchive(file, "zip")).toEqual([
      { name: "报告", size: 0, isDirectory: true, modified: expect.any(String) },
      { name: "报告/年度总结.txt", size: 5, isDirectory: false, modified: expect.any(String) },
      { name: "readme.md", size: 4, isDirectory: false, modified: expect.any(String) },
    ]);
  });

  it("reads GBK names that Windows writes without the UTF-8 flag", async () => {
    // "中文.txt" in GBK
    const gbk = Buffer.concat([Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from(".txt")]);
    const file = await write("win.zip", zipFixture([{ name: gbk, data: "x", utf8: false }]));
    expect((await readZipEntries(file))[0]!.name).toBe("中文.txt");
  });

  it("lists tar.gz with real Chinese, GNU long and PAX names (GNU tar escaped them)", async () => {
    const long = `${"深".repeat(60)}/file.txt`;
    const file = await write("site.tar.gz", gzipSync(tarFixture([
      { name: "站点/", type: "5" },
      { name: "站点/首页.html", data: "<h1>hi</h1>" },
      { name: long, data: "a", longName: "gnu" },
      { name: `pax/${"长".repeat(50)}.txt`, data: "b", longName: "pax" },
      { name: "站点/link", type: "2", linkName: "/etc/passwd" },
    ])));
    const names = (await listArchive(file, "tar.gz")).map((entry) => entry.name);
    expect(names).toEqual(["站点", "站点/首页.html", long, `pax/${"长".repeat(50)}.txt`, "站点/link"]);
  });

  it("reads CP437 names, the ZIP default, without merging different ones", async () => {
    // "café.txt" and "cafü.txt" in CP437 (é = 0x82, ü = 0x81) both decoded
    // to "caf�.txt" and extraction kept only the second.
    const cafe = Buffer.concat([Buffer.from("caf"), Buffer.from([0x82]), Buffer.from(".txt")]);
    const cafu = Buffer.concat([Buffer.from("caf"), Buffer.from([0x81]), Buffer.from(".txt")]);
    const file = await write("dos.zip", zipFixture([{ name: cafe, data: "e", utf8: false }, { name: cafu, data: "u", utf8: false }]));
    expect((await readZipEntries(file)).map((entry) => entry.name)).toEqual(["café.txt", "cafü.txt"]);
    const result = await extract("dos-x.zip", zipFixture([{ name: cafe, data: "e", utf8: false }, { name: cafu, data: "u", utf8: false }]), "zip");
    expect(await readFile(path.join(dir, result.folderName, "café.txt"), "utf8")).toBe("e");
    expect(await readFile(path.join(dir, result.folderName, "cafü.txt"), "utf8")).toBe("u");
  });

  it("reads an archive behind a prefix, like a JAR with a launcher script", async () => {
    // Offsets in the central directory count from the ZIP data, not the
    // file: the prefixed JAR was reported as corrupt.
    const zip = zipFixture([{ name: "META-INF/MANIFEST.MF", data: "Manifest-Version: 1.0\n" }, { name: "readme.txt", data: "hello", deflate: true }]);
    const file = await write("app.jar", Buffer.concat([Buffer.from("#!/bin/sh\nexec java -jar \"$0\" \"$@\"\n"), zip]));
    expect((await readZipEntries(file)).map((entry) => entry.name)).toEqual(["META-INF/MANIFEST.MF", "readme.txt"]);
    const result = await extract("app2.jar", Buffer.concat([Buffer.from("#!/bin/sh\n"), zip]), "zip");
    expect(await readFile(path.join(dir, result.folderName, "readme.txt"), "utf8")).toBe("hello");
  });

  it("refuses two files under one name instead of keeping the last", async () => {
    const file = await write("twice.zip", zipFixture([{ name: "a.txt", data: "first" }, { name: "a.txt", data: "second" }]));
    await expect(planExtraction(file, "zip")).rejects.toMatchObject({ code: "duplicateName", detail: "a.txt" });
  });

  it("reports a damaged archive as corrupt", async () => {
    const file = await write("broken.zip", Buffer.from("not a zip at all"));
    await expect(listArchive(file, "zip")).rejects.toMatchObject({ code: "corrupt" });
    const tar = await write("broken.tar", Buffer.alloc(512, 7));
    await expect(listArchive(tar, "tar")).rejects.toMatchObject({ code: "corrupt" });
  });
});

describe("extraction", () => {
  it.each(["zip", "tar", "tar.gz"] as const)("uses the opened %s through listing, planning and extraction", async kind => {
    const fixture = (text: string) => {
      const entries = [{ name: `${text}.txt`, data: text }];
      return kind === "zip" ? zipFixture(entries) : kind === "tar" ? tarFixture(entries) : gzipSync(tarFixture(entries));
    };
    const file = await write("file." + kind, fixture("first"));
    const handle = await open(file, "r");
    try {
      await rename(file, file + ".old");
      await writeFile(file, fixture("other"));
      expect((await listArchive(handle, kind)).map(entry => entry.name)).toEqual(["first.txt"]);
      const plan = await planExtraction(handle, kind);
      const result = await extractArchive({ filePath: handle, kind, archiveName: "file." + kind, parentDir: dir, plan });
      expect(await readFile(path.join(dir, result.folderName, "first.txt"), "utf8")).toBe("first");
    } finally { await handle.close(); }
  });
  it.each(["zip", "tar"] as const)("counts shared implicit parents exactly once in %s admission", async kind => {
    const fixture = kind === "zip" ? zipFixture : tarFixture;
    const file = await write("parents." + kind, fixture([{ name: "one/two/a", data: "a" }, { name: "one/two/b", data: "b" }]));
    expect(await planExtraction(file, kind)).toMatchObject({ files: 2, directories: 2 });
  });

  it("refuses the entry limit before materializing implicit folders", async () => {
    const entries = Array.from({ length: 200 }, (_, index) => ({ name: `${index}/${"a/".repeat(100)}file.txt` }));
    const file = await write("parents.zip", zipFixture(entries));
    await expect(planExtraction(file, "zip")).rejects.toMatchObject({ code: "tooManyEntries" });
    expect(await readdir(dir)).toEqual(["parents.zip"]);
  });

  it("does not publish a loose archive under a reserved rollback directory name", async () => {
    const name = process.platform === "win32" ? ".VCH-BACKUP-old.zip" : ".vch-backup-old.zip";
    await expect(extract(name, zipFixture([{ name: "notes.txt" }]), "zip")).rejects.toMatchObject({ code: "unsafePath" });
    expect(await readdir(dir)).toEqual([name]);
  });

  it("refuses ZIP files that would overwrite each other on a Windows volume", async () => {
    const file = await write("case.zip", zipFixture([{ name: "docs/A.txt", data: "one" }, { name: "Docs/a.txt", data: "two" }]));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try { await expect(planExtraction(file, "zip")).rejects.toMatchObject({ code: "duplicateName" }); }
    finally { platform.mockRestore(); }
  });
  it("extracts a ZIP with one top-level folder as that folder", async () => {
    const result = await extract("project.zip", zipFixture([
      { name: "project/", directory: true },
      { name: "project/src/main.ts", data: "console.log(1)", deflate: true },
      { name: "project/README.md", data: "readme" },
    ]), "zip");
    expect(result).toMatchObject({ folderName: "project", files: 2, skipped: 0 });
    expect(await tree(path.join(dir, "project"))).toEqual(["README.md", "src/", "src/main.ts"]);
    expect(await readFile(path.join(dir, "project/src/main.ts"), "utf8")).toBe("console.log(1)");
    expect(result.createdDirectories.map((d) => path.relative(dir, d).split(path.sep).join("/"))).toEqual(["project", "project/src"]);
  });

  it("names the folder after the archive when members are loose, and never reuses a taken name", async () => {
    await mkdir(path.join(dir, "photos"));
    const result = await extract("photos.tar", tarFixture([{ name: "a.jpg", data: "1" }, { name: "b.jpg", data: "2" }]), "tar");
    expect(result.folderName).toBe("photos (2)");
    expect(await tree(path.join(dir, "photos (2)"))).toEqual(["a.jpg", "b.jpg"]);
    expect(await readdir(path.join(dir, "photos"))).toEqual([]);
  });

  it("skips links and devices and writes nothing outside the folder", async () => {
    const zipResult = await extract("links.zip", zipFixture([
      { name: "ok.txt", data: "ok" },
      { name: "escape", data: "/etc", symlink: true },
    ]), "zip");
    expect(zipResult).toMatchObject({ files: 1, skipped: 1 });
    const tarResult = await extract("links.tgz", gzipSync(tarFixture([
      { name: "ok.txt", data: "ok" },
      { name: "sym", type: "2", linkName: "../../etc" },
      { name: "hard", type: "1", linkName: "/etc/passwd" },
      { name: "dev", type: "3" },
    ])), "tar.gz");
    expect(tarResult).toMatchObject({ files: 1, skipped: 3 });
    for (const folder of [zipResult.folderName, tarResult.folderName]) {
      for (const name of await tree(path.join(dir, folder))) {
        const stat = await lstat(path.join(dir, folder, name));
        expect(stat.isFile() || stat.isDirectory()).toBe(true);
      }
    }
  });

  it.each(["tar", "zip"] as const)("validates storage names before publishing %s and tracks the largest member", async kind => {
    const fixture = kind === "tar" ? tarFixture : zipFixture;
    const invalid = await write("spaces." + kind, fixture([{ name: "bad /file", data: "a" }]));
    await expect(planExtraction(invalid, kind)).rejects.toMatchObject({ code: "unsafePath" });
    const valid = await write("members." + kind, fixture([{ name: "a", data: "one" }, { name: "b", data: "four" }]));
    expect(await planExtraction(valid, kind)).toMatchObject({ totalBytes: 7, largestFileBytes: 4 });
  });

  it("stops TAR preview at its expanded byte budget and propagates cancellation", async () => {
    const { walkTar } = await import("../tar-reader");
    const archive = await write("bounded.tgz", gzipSync(tarFixture([{ name: "one", data: "small" }, { name: "two", data: "small" }])));
    const seen: string[] = [];
    await expect(walkTar(archive, true, async member => { seen.push(member.name); }, { maxExpandedBytes: 1024 })).rejects.toThrow(/expanded byte limit/);
    expect(seen).toEqual(["one"]);
    await expect(listArchive(archive, "tar.gz", AbortSignal.abort())).rejects.toThrow();
    await expect(planExtraction(archive, "tar.gz", AbortSignal.abort())).rejects.toThrow();
    const plan = await planExtraction(archive, "tar.gz");
    await expect(extractArchive({ filePath: archive, archiveName: "bounded.tgz", kind: "tar.gz", parentDir: dir, plan, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["bounded.tgz"]);
  });

  it("reselects and admits a new name when the first candidate becomes occupied", async () => {
    const filePath = await write("reports.zip", zipFixture([{ name: "doc.txt", data: "hello" }]));
    const plan = await planExtraction(filePath, "zip");
    const admitted: string[] = [];
    const result = await extractArchive({ filePath, kind: "zip", archiveName: "reports.zip", parentDir: dir, plan,
      beforePublish: async (name, members) => {
        admitted.push(name);
        expect(members).toContainEqual({ relativePath: name + "/doc.txt", size: 5 });
        if (admitted.length === 1) await mkdir(path.join(dir, name));
      },
    });
    expect(admitted).toEqual(["reports", "reports (2)"]);
    expect(result.folderName).toBe("reports (2)");
    expect(await readdir(path.join(dir, "reports"))).toEqual([]);
  });

  it("refuses traversal before writing anything", async () => {
    const file = await write("evil.zip", zipFixture([{ name: "fine.txt", data: "x" }, { name: "../../evil.txt", data: "pwned" }]));
    await expect(planExtraction(file, "zip")).rejects.toMatchObject({ code: "unsafePath" });
    const tar = await write("evil.tar", tarFixture([{ name: "a/../../evil.txt", data: "pwned" }]));
    await expect(planExtraction(tar, "tar")).rejects.toMatchObject({ code: "unsafePath" });
    expect((await readdir(dir)).sort()).toEqual(["evil.tar", "evil.zip"]);
  });

  it("refuses encrypted entries, unknown methods and empty archives", async () => {
    const encrypted = await write("secret.zip", zipFixture([{ name: "a.txt", data: "x", encrypted: true }]));
    await expect(planExtraction(encrypted, "zip")).rejects.toMatchObject({ code: "encrypted" });
    const bzip = await write("bz.zip", zipFixture([{ name: "a.txt", data: "x", method: 12 }]));
    await expect(planExtraction(bzip, "zip")).rejects.toMatchObject({ code: "unsupportedMethod" });
    const empty = await write("empty.tar", tarFixture([]));
    await expect(planExtraction(empty, "tar")).rejects.toMatchObject({ code: "empty" });
  });

  it("checks the declared size against the limit before writing", async () => {
    const file = await write("bomb.zip", zipFixture([{ name: "big.bin", data: "x", declaredSize: 3 * 1024 ** 3 }]));
    await expect(planExtraction(file, "zip")).rejects.toMatchObject({ code: "tooLarge" });
  });

  it("stops an entry that inflates past its declared size and leaves no folder behind", async () => {
    const file = await write("liar.zip", zipFixture([{ name: "liar.txt", data: "x".repeat(10_000), deflate: true, declaredSize: 10 }]));
    const plan = await planExtraction(file, "zip");
    await expect(extractArchive({ filePath: file, kind: "zip", archiveName: "liar.zip", parentDir: dir, plan })).rejects.toMatchObject({ code: "corrupt" });
    expect(await readdir(dir)).toEqual(["liar.zip"]);
  });
});
