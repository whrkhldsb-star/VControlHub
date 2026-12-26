// @vitest-environment node
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => { vi.stubEnv("DB_POOL_SIZE", "6"); });

import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { FileOperationUncertainError } from "@/lib/storage";
import { closeSshPool } from "@/lib/ssh/client";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { startSftpFsServer } from "@/test/helpers/sftp-fs-server";
import { transferFileEntry, type TransferInput } from "../transfer-operation";

/**
 * A copy and a move between a LOCAL node and an SFTP node served by the in-process SSH server (real files behind
 * a real SFTP subsystem). The stand-in serves POSIX paths only, so this runs where CI runs, not on Windows.
 */
const posix = process.platform !== "win32";
const enabled = posix && process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";

describe.skipIf(!enabled)("copy and move between a LOCAL node and an SFTP node", () => {
  const id = randomUUID();
  const local = `w9l-local-${id}`;
  const sftp = `w9l-sftp-${id}`;
  const session: SessionPayload = { userId: id, username: `w9l-${id}`, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  let sandbox: string;
  let server: Awaited<ReturnType<typeof startSftpFsServer>>;

  beforeAll(async () => {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), "w9l-sftp-")));
    server = await startSftpFsServer({ sandbox, username: "storage", password: "storage-pass" });
  });
  afterAll(async () => {
    await closeSshPool();
    await server?.close();
    rmSync(sandbox, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    assertDisposableTestDatabase();
    rmSync(join(sandbox, "local"), { recursive: true, force: true });
    rmSync(join(sandbox, "remote"), { recursive: true, force: true });
    mkdirSync(join(sandbox, "local/docs/sub"), { recursive: true });
    mkdirSync(join(sandbox, "remote/inbox"), { recursive: true });
    writeFileSync(join(sandbox, "local/docs/a.txt"), "alpha");
    writeFileSync(join(sandbox, "local/docs/sub/b.txt"), "bravo-bravo");
    writeFileSync(join(sandbox, "remote/inbox/c.txt"), "charlie");
    await prisma.team.create({ data: { id, name: `w9l-${id}`, slug: `w9l-${id}` } });
    await prisma.user.create({ data: { id, username: `w9l-${id}`, passwordHash: "unused", mustChangePassword: false } });
    await prisma.server.create({ data: {
      id, name: `w9l-${id}`, host: "127.0.0.1", port: server.port, username: "storage", connectionType: "PASSWORD",
      password: encryptServerPassword("storage-pass"), managementMode: "DIRECT", operatingSystem: "LINUX", teamId: id,
    } });
    await prisma.storageNode.createMany({ data: [
      { id: local, name: "w9l local", basePath: join(sandbox, "local"), driver: "LOCAL", teamId: id },
      { id: sftp, name: "w9l sftp", basePath: join(sandbox, "remote"), driver: "SFTP", teamId: id, serverId: id,
        host: "127.0.0.1", port: server.port, username: "storage", hostKeySha256: server.fingerprint },
    ] });
    await prisma.fileEntry.createMany({ data: [
      { id: `${id}-docs`, storageNodeId: local, name: "docs", relativePath: "docs", entryType: "DIRECTORY" },
      { storageNodeId: local, name: "a.txt", relativePath: "docs/a.txt", entryType: "FILE", size: BigInt(5) },
      { storageNodeId: local, name: "sub", relativePath: "docs/sub", entryType: "DIRECTORY" },
      { storageNodeId: local, name: "b.txt", relativePath: "docs/sub/b.txt", entryType: "FILE", size: BigInt(11) },
      { id: `${id}-inbox`, storageNodeId: sftp, name: "inbox", relativePath: "inbox", entryType: "DIRECTORY" },
      { storageNodeId: sftp, name: "c.txt", relativePath: "inbox/c.txt", entryType: "FILE", size: BigInt(7) },
    ] });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.fileVersion.deleteMany({ where: { fileEntry: { storageNodeId: { in: [local, sftp] } } } });
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: { in: [local, sftp] } } });
    await prisma.storageNode.deleteMany({ where: { id: { in: [local, sftp] } } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
  });

  const transfer = (overrides: Partial<TransferInput>) => transferFileEntry({
    session, fileEntryId: `${id}-docs`, targetNodeId: sftp, targetDir: ".", policy: "rename", move: false, locale: "en",
    lockWaitMs: 2_000, bytes: { add: () => undefined }, ...overrides,
  });
  const staged = (directory: string) => readdirSync(directory).filter(name => name.startsWith(".vch-"));

  it("copies a LOCAL folder onto the SFTP node, every file under its own name only when complete", async () => {
    expect(await transfer({})).toMatchObject({ path: "docs", copied: 4 });
    expect(readFileSync(join(sandbox, "remote/docs/sub/b.txt"), "utf8")).toBe("bravo-bravo");
    expect(staged(join(sandbox, "remote/docs"))).toEqual([]);
    expect(await prisma.fileEntry.count({ where: { storageNodeId: sftp, relativePath: { startsWith: "docs" } } })).toBe(4);
  });

  it("moves an SFTP folder to the LOCAL node and only then recycles it, keeping its bytes", async () => {
    const outcome = await transfer({ fileEntryId: `${id}-inbox`, targetNodeId: local, move: true });
    expect(outcome.path).toBe("inbox");
    expect(readFileSync(join(sandbox, "local/inbox/c.txt"), "utf8")).toBe("charlie");
    expect(await prisma.fileEntry.count({ where: { storageNodeId: sftp, isDeleted: true } })).toBe(2);
    expect(existsSync(join(sandbox, "remote/inbox/c.txt"))).toBe(true);
  });

  it("leaves the SFTP node without a half-written file when the copy stops", async () => {
    const stop = new AbortController();
    await expect(transfer({ signal: stop.signal, move: true, onProgress: async done => { if (done === 2) stop.abort(new Error("Stopped on request")); } }))
      .rejects.toThrow(/2 of 4 items arrived/);
    expect(readdirSync(join(sandbox, "remote/docs"))).toEqual(["a.txt"]);
    expect(await prisma.fileEntry.count({ where: { storageNodeId: local, isDeleted: false } })).toBe(4);
  });

  it("keeps an SFTP source changed after arrival even at the same size and modification time", async () => {
    const file = join(sandbox, "remote/inbox/c.txt");
    const original = statSync(file);
    await expect(transfer({
      fileEntryId: `${id}-inbox`, targetNodeId: local, move: true,
      onArrived: async () => {
        writeFileSync(file, "changed");
        utimesSync(file, original.atime, original.mtime);
      },
    })).rejects.toBeInstanceOf(FileOperationUncertainError);
    expect(readFileSync(join(sandbox, "local/inbox/c.txt"), "utf8")).toBe("charlie");
    expect(readFileSync(file, "utf8")).toBe("changed");
    expect(await prisma.fileEntry.count({ where: { storageNodeId: sftp, isDeleted: true } })).toBe(0);
  });
});
