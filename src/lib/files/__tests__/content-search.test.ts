import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdir, mkdtemp, open, realpath, rm, writeFile, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { findManyMock, findUniqueMock, entryFindManyMock, teamWhereMock, accessMock, pinMock, storage } = vi.hoisted(() => ({
  findManyMock: vi.fn(),
  findUniqueMock: vi.fn(),
  entryFindManyMock: vi.fn().mockResolvedValue([]),
  teamWhereMock: vi.fn(),
  accessMock: vi.fn(),
  pinMock: vi.fn(),
  storage: {} as { pinLocalArchiveDirectory?: typeof import("@/lib/storage").pinLocalArchiveDirectory },
}));

/**
 * On Windows the walk pins every folder it enters with a PowerShell helper that compiles C# on each start
 * (storage's own tests cover it). A test about which matches come back opens the folder in-process instead,
 * so a busy machine cannot push it past the search's time budget.
 */
async function openFolderInProcess(basePath: string, relativePath: string) {
  const cwd = path.join(await realpath(basePath), relativePath);
  return { cwd, openChild: (name: string) => open(path.join(cwd, name), "r"), close: async () => undefined };
}

vi.mock("@/lib/db", () => ({
  prisma: {
    storageNode: { findMany: findManyMock, findUnique: findUniqueMock },
    fileEntry: { findMany: entryFindManyMock },
  },
}));
vi.mock("@/lib/auth/team-scope", () => ({ activeCustomerTeamWhere: teamWhereMock }));
vi.mock("@/lib/logging", () => ({
  createLogger: () => ({
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  }),
}));
vi.mock("@/lib/ssh/client", () => ({
  execRemoteCommand: vi.fn(),
}));
vi.mock("@/lib/storage", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/storage")>();
  storage.pinLocalArchiveDirectory = original.pinLocalArchiveDirectory;
  return {
    ...original,
    assertStorageAccess: accessMock,
    pinLocalArchiveDirectory: pinMock,
    resolveLocalAbsolutePath: vi.fn((base: string, rel: string) => `${base}/${rel}`),
  };
});
vi.mock("@/lib/ssh/ssh-key-crypto", async () =>
  (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
    decryptSshPrivateKey: (value: string) => value.replace(/^enc:/, ""),
    decryptServerPassword: (value: string) => value,
  }));

import { sanitizeSearchQuery, searchFileContents } from "../content-search";

// These tests focus on the pure functions and query sanitization.
// The full search functions require DB + SSH mocking which is covered
// by the integration test in the API route.

describe("sanitizeSearchQuery", () => {
  it("removes null bytes and control characters", () => {
    expect(sanitizeSearchQuery("hello\x00world")).toBe("helloworld");
    expect(sanitizeSearchQuery("test\x1b[31m")).toBe("test[31m");
    expect(sanitizeSearchQuery("query\x7f")).toBe("query");
  });

  it("preserves normal text", () => {
    expect(sanitizeSearchQuery("hello world")).toBe("hello world");
    expect(sanitizeSearchQuery("config.json")).toBe("config.json");
  });

  it("preserves unicode", () => {
    expect(sanitizeSearchQuery("你好世界")).toBe("你好世界");
  });
});

describe("searchFileContents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findManyMock.mockResolvedValue([]);
    entryFindManyMock.mockResolvedValue([]);
    teamWhereMock.mockReturnValue({});
    accessMock.mockResolvedValue({ allowed: true });
    pinMock.mockImplementation(openFolderInProcess);
  });

  it.each(["WEBDAV", "AGENT"])("reports an incomplete search for a readable %s node without a scanner", async driver => {
    findManyMock.mockResolvedValue([{ id: "remote", name: "private-name", driver, basePath: "/" }]);
    const result = await searchFileContents({ query: "hello" });
    expect(result).toEqual({ results: [], totalMatches: 0, truncated: false, incomplete: true });
  });

  it("returns empty results for empty query", async () => {
    const result = await searchFileContents({ query: "" });
    expect(result.results).toEqual([]);
    expect(result.totalMatches).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("filters soft-deleted entries out of results with a search-scoped tombstone query", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vch-content-search-"));
    try {
      // Real files on a real LOCAL node — the walk must actually run so
      // the tombstone filter is exercised non-vacuously.
      await writeFile(path.join(dir, "recycled.txt"), "match here\nnothing\n");
      await writeFile(path.join(dir, "live.txt"), "start\r\nmatch again\r\n\r\n4:match here\n");
      findManyMock.mockResolvedValue([
        { id: "node-a", name: "local", driver: "LOCAL", basePath: dir },
      ]);
      entryFindManyMock.mockResolvedValue([
        { storageNodeId: "node-a", relativePath: "recycled.txt" },
      ]);

      const result = await searchFileContents({
        query: "match",
        nodeId: "node-a",
        session: { userId: "u1", roles: ["operator"], currentTeamId: "team-a" },
      });

      expect(
        result.results.some((r) => r.relativePath === "recycled.txt"),
      ).toBe(false);
      expect(result.results).toMatchObject([{
        relativePath: "live.txt", snippets: ["match again", "4:match here"], lineNumbers: [2, 4],
      }]);

      // Regression: the tombstone lookup must be scoped to this search's
      // (node, path) pairs — the old global scan pulled every tenant's
      // tombstones with no node filter and silently truncated at 10k rows.
      // The LOCAL walk asks about exactly the paths it matched.
      const tombstoneArg = entryFindManyMock.mock.calls[0]![0] as {
        where: { isDeleted: boolean; storageNodeId: string; relativePath: { in: string[] } };
      };
      expect(tombstoneArg.where.isDeleted).toBe(true);
      expect(tombstoneArg.where.storageNodeId).toBe("node-a");
      expect([...tombstoneArg.where.relativePath.in].sort()).toEqual([
        "live.txt",
        "recycled.txt",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("filters a matched file whose parent alone is in the recycle bin", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vch-content-parent-"));
    try {
      for (const folder of ["gone", "gone-too"]) {
        await mkdir(path.join(dir, folder));
        await writeFile(path.join(dir, folder, "child.txt"), "match");
      }
      findManyMock.mockResolvedValue([{ id: "n", name: "local", driver: "LOCAL", basePath: dir }]);
      entryFindManyMock.mockImplementation(async ({ where }) =>
        (where.relativePath?.in ?? where.OR?.[0]?.relativePath.in)?.includes("gone") ? [{ storageNodeId: "n", relativePath: "gone" }] : []);
      const found = await searchFileContents({ query: "match", nodeId: "n", session: { userId: "u1", roles: ["operator"], currentTeamId: "team-a" } });
      expect(found.results.map(row => row.relativePath)).toEqual(["gone-too/child.txt"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("searches dotfiles such as .env and .gitignore", async () => {
    // Node gives ".env" no extension and the name list lacked the dot.
    const dir = await mkdtemp(path.join(os.tmpdir(), "vch-content-dotfiles-"));
    try {
      for (const name of [".env", ".gitignore", ".npmrc", ".editorconfig", "notes.txt"]) await writeFile(path.join(dir, name), "needle\n");
      findManyMock.mockResolvedValue([{ id: "node-a", name: "local", driver: "LOCAL", basePath: dir }]);
      entryFindManyMock.mockResolvedValue([]);
      const result = await searchFileContents({ query: "needle", nodeId: "node-a", session: { userId: "u1", roles: ["operator"], currentTeamId: "team-a" } });
      expect(result.results.map((r) => r.relativePath).sort()).toEqual([".editorconfig", ".env", ".gitignore", ".npmrc", "notes.txt"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("searches ordinary files without returning rollback or staging data", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vch-search-private-"));
    try {
      await writeFile(path.join(root, "notes.txt"), "needle");
      await writeFile(path.join(root, ".vch-backup-old.txt"), "needle");
      await mkdir(path.join(root, ".vch-copy-old"));
      await writeFile(path.join(root, ".vch-copy-old", "notes.txt"), "needle");
      findManyMock.mockResolvedValue([{ id: "n", name: "local", driver: "LOCAL", basePath: root }]);
      expect((await searchFileContents({ query: "needle" })).results.map(row => row.relativePath)).toEqual(["notes.txt"]);
      expect((await searchFileContents({ query: "needle", searchPath: ".vch-copy-old" })).results).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("checks the physical search directory even when a previously resolved location is stale", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "vch-search-identity-"));
    try {
      const root = path.join(base, "node"), outside = path.join(base, "other");
      await mkdir(root); await mkdir(outside);
      await writeFile(path.join(outside, "notes.txt"), "needle");
      await symlink(outside, path.join(root, "docs"), process.platform === "win32" ? "junction" : "dir");
      findManyMock.mockResolvedValue([{ id: "n", name: "local", driver: "LOCAL", basePath: root }]);
      // Refusing the junction is the pin's job on Windows.
      pinMock.mockImplementation(storage.pinLocalArchiveDirectory!);
      // resolveLocalAbsolutePath is the fixture's lexical lookup; the reader must still verify the opened location.
      expect((await searchFileContents({ query: "needle", searchPath: "docs" })).results).toEqual([]);
    } finally { await rm(base, { recursive: true, force: true }); }
  });

  it("does not let recycle-bin matches use up the result cap", async () => {
    // 101 deleted matches filled the 100 places before the live one was
    // reached; filtered afterwards, nothing was left. The first 101 matches
    // the walk reports are the deleted ones, in whatever order the folder
    // lists its files.
    const dir = await mkdtemp(path.join(os.tmpdir(), "vch-content-recycle-"));
    try {
      for (let i = 0; i < 102; i++) await writeFile(path.join(dir, `note-${i}.txt`), "needle\n");
      findManyMock.mockResolvedValue([{ id: "node-a", name: "local", driver: "LOCAL", basePath: dir }]);
      const deleted = new Set<string>();
      type Paths = { relativePath: { in: string[] } };
      entryFindManyMock.mockImplementation(async ({ where }: { where: Partial<Paths> & { OR?: Paths[] } }) => {
        const asked = where.relativePath?.in ?? where.OR?.flatMap((scope) => scope.relativePath.in) ?? [];
        if (deleted.size === 0) for (const relativePath of asked) deleted.add(relativePath);
        return asked.filter((relativePath) => deleted.has(relativePath)).map((relativePath) => ({ storageNodeId: "node-a", relativePath }));
      });
      const result = await searchFileContents({ query: "needle", nodeId: "node-a", session: { userId: "u1", roles: ["operator"], currentTeamId: "team-a" } });
      expect(deleted.size).toBe(101);
      expect(result.results).toHaveLength(1);
      expect(deleted.has(result.results[0]!.relativePath)).toBe(false);
      expect(result.truncated).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects an ambiguous SFTP search root before authorization or traversal", async () => {
    findManyMock.mockResolvedValue([{ id: "node-sftp", name: "remote", driver: "SFTP", basePath: "/data" }]);
    const result = await searchFileContents({
      query: "needle", searchPath: "projects\\docs",
      session: { userId: "user", roles: ["operator"], currentTeamId: "team" },
    });
    expect(result.results).toEqual([]);
    expect(accessMock).not.toHaveBeenCalled();
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  it("authorizes a canonical search root and batches only its losslessly representable SFTP matches", async () => {
    findManyMock.mockResolvedValue([
      { teamId: "team-a", id: "node-sftp", name: "remote", driver: "SFTP", basePath: "/srv/data" },
    ]);
    findUniqueMock.mockResolvedValue({
      teamId: "team-a",
      id: "node-sftp",
      name: "remote",
      basePath: "/srv/data",
      server: {
        teamId: "team-a",
        id: "srv-1",
        operatingSystem: "linux",
        host: "10.0.0.5",
        port: 22,
        username: "root",
        connectionType: "PASSWORD",
        managementMode: "DIRECT",
        password: "pw",
        hostKeySha256: null,
        sshKey: null,
      },
    });
    const { execRemoteCommand } = await import("@/lib/ssh/client");
    vi.mocked(execRemoteCommand)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: Buffer.from([
          "/srv/data/docs/a.txt", "/srv/data/docs/a.txt:b.txt", "/srv/data/docs-extra/c.txt",
          "/srv/data/docs/old\\copy.txt", "/srv/data/docs/.vch-backup-old.txt", "",
        ].join("\0")).toString("base64"),
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: Buffer.from("/srv/data/docs/a.txt\x003:match alpha\n/srv/data/docs/a.txt:b.txt\x007:match beta\n").toString("base64"),
        stderr: "",
      });

    const result = await searchFileContents({
      query: "match",
      nodeId: "node-sftp",
      searchPath: "/docs//",
      session: { userId: "u1", roles: ["operator"], currentTeamId: "team-a" },
    });

    expect(result.results).toHaveLength(2);
    expect(accessMock).toHaveBeenCalledWith(expect.objectContaining({ relativePath: "docs" }));
    expect(vi.mocked(execRemoteCommand).mock.calls[0]![0].command).toContain("cd -P -- '/srv/data/docs'");
    expect(result.results.map((row) => row.relativePath)).toEqual(["docs/a.txt", "docs/a.txt:b.txt"]);
    expect(result.results[0]).toMatchObject({ snippets: ["match alpha"], lineNumbers: [3] });
    expect(result.results[1]).toMatchObject({ snippets: ["match beta"], lineNumbers: [7] });
    // One exec for the grep -l sweep plus ONE for the whole snippet batch —
    // the old path ran one sequential exec per matched file.
    expect(execRemoteCommand).toHaveBeenCalledTimes(2);
    const snippetCommand = (
      vi.mocked(execRemoteCommand).mock.calls[1]![0] as { command: string }
    ).command;
    expect(snippetCommand).toContain("grep -HnIF");
    expect(snippetCommand).toContain("/srv/data/docs/a.txt");
    expect(snippetCommand).toContain("/srv/data/docs/a.txt:b.txt");
    expect(snippetCommand).not.toContain("copy.txt");
    expect(snippetCommand).not.toContain("docs-extra");
    expect(snippetCommand).not.toContain(".vch-backup-old.txt");

    const fullPage = "/srv/data/docs/old\\copy.txt\0".repeat(101);
    vi.mocked(execRemoteCommand).mockResolvedValueOnce({ exitCode: 0, stdout: Buffer.from(fullPage).toString("base64"), stderr: "" });
    expect(await searchFileContents({ query: "match", searchPath: "docs" })).toMatchObject({ results: [], truncated: true });
    expect(execRemoteCommand).toHaveBeenCalledTimes(3);
  });

  it("connects to an SFTP node the way file operations do: its own endpoint and the server's key", async () => {
    // The server was passed without its key id or connection type, so a
    // key-based server was treated as a password one without a password:
    // every search of it failed silently. Node overrides were ignored too.
    findManyMock.mockResolvedValue([{ teamId: null, id: "node-sftp", name: "remote", driver: "SFTP", basePath: "/srv/data" }]);
    findUniqueMock.mockResolvedValue({
      teamId: null,
      id: "node-sftp",
      name: "remote",
      basePath: "/srv/data",
      host: "198.51.100.20",
      port: 2222,
      username: "storage-user",
      hostKeySha256: "SHA256:node-pin",
      server: {
        teamId: null,
        id: "srv-1", operatingSystem: "LINUX", host: "192.0.2.10", port: 22, username: "root",
        connectionType: "SSH_KEY", managementMode: "DIRECT", password: null, hostKeySha256: null,
        sshKey: { teamId: null, privateKey: "enc:PRIVATE KEY", passphrase: null },
      },
    });
    const { execRemoteCommand } = await import("@/lib/ssh/client");
    vi.mocked(execRemoteCommand).mockResolvedValue({ exitCode: 1, stdout: "", stderr: "" });

    await searchFileContents({ query: "needle", nodeId: "node-sftp" });

    expect(execRemoteCommand).toHaveBeenCalledWith(expect.objectContaining({
      host: "198.51.100.20",
      port: 2222,
      username: "storage-user",
      privateKey: "PRIVATE KEY",
      hostKeySha256: "SHA256:node-pin",
    }));
  });

  it("applies activeCustomerTeamWhere when session is provided", async () => {
    teamWhereMock.mockReturnValue({
      teamId: "team-a",
    });
    await searchFileContents({
      query: "secret",
      session: { userId: "u1", roles: ["operator"], currentTeamId: "team-a" },
    });
    expect(teamWhereMock).toHaveBeenCalledWith({
      userId: "u1",
      roles: ["operator"],
      currentTeamId: "team-a",
    });
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          teamId: "team-a",
        }),
      }),
    );
  });
});
