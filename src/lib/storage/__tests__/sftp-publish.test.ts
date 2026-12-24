/** @vitest-environment node */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const connection = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@/lib/ssh/client", async () => ({ connectSsh: connection.connect, usesAgentOnly: (await vi.importActual<typeof import("@/lib/ssh/client-connection")>("@/lib/ssh/client-connection")).usesAgentOnly }));
vi.mock("@/lib/ssh/sftp-credentials", () => ({ resolveStorageSshCredentials: () => ({ password: "test" }) }));
vi.mock("../remote-containment", () => ({
  resolveStorageRemotePath: async (_node: unknown, relative: string) => ({ remotePath: "/root/" + relative }),
}));

import { writeStorageFileFromLocalPath, type StorageFileNode } from "../file-content";

type Done = (error?: Error | null) => void;
const destination = "/root/file";
const files = new Map<string, string>();
class SftpStatusError extends Error {
  constructor(readonly code: number) { super("SFTP request failed"); }
}

const sftp = {
  end: vi.fn(),
  _extensions: {} as Record<string, string>,
  stat: (_path: string, done: Done) => done(null),
  lstat: (name: string, done: (err: Error | null, attrs?: { isFile(): boolean }) => void) => {
    if (files.has(name)) done(null, { isFile: () => true });
    else done(new SftpStatusError(2));
  },
  createWriteStream(name: string) {
    const chunks: Buffer[] = [];
    return new Writable({
      write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
      final(done) { files.set(name, Buffer.concat(chunks).toString()); done(); },
    });
  },
  ext_openssh_rename: vi.fn((_from: string, _to: string, done: Done) => done(new SftpStatusError(8))),
  rename: vi.fn(),
  unlink: vi.fn((name: string, done: Done) => { files.delete(name); done(); }),
};

function renameExclusive(from: string, to: string, done: Done) {
  if (!files.has(from) || files.has(to)) return done(new Error("rename refused"));
  files.set(to, files.get(from)!);
  files.delete(from);
  done();
}

let root: string;
const publish = () => writeStorageFileFromLocalPath({ driver: "SFTP" } as StorageFileNode, "file", path.join(root, "upload"));

beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(path.join(tmpdir(), "sftp-publish-"));
  await writeFile(path.join(root, "upload"), "new");
  files.clear();
  connection.connect.mockResolvedValue({
    sftp(done: (err: null, channel: typeof sftp) => void) { done(null, sftp); },
    end() {},
  });
  sftp._extensions = { "posix-rename@openssh.com": "1" };
  sftp.rename.mockImplementation(renameExclusive);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("uses ordinary exclusive rename for a new target", async () => {
  await publish();
  expect([...files]).toEqual([[destination, "new"]]);
  expect(sftp.ext_openssh_rename).not.toHaveBeenCalled();
  expect(sftp.unlink).not.toHaveBeenCalled();
});

it.each([false, true])("checks ownership after SFTP staging before rename (overwrite %s)", async overwrite => {
  if (overwrite) files.set(destination, "old");
  const loss = new AbortController();
  const guard = { signal: loss.signal, assertHeld: () => loss.signal.throwIfAborted() };
  const refused = new Error("lock lost");
  const beforePublish = vi.fn(async () => {
    expect([...files.keys()].some(name => name.includes(".vch-upload-"))).toBe(true);
    loss.abort(refused);
  });
  await expect(writeStorageFileFromLocalPath({ driver: "SFTP" } as StorageFileNode, "file", path.join(root, "upload"), {
    guard, beforePublish,
  })).rejects.toBe(refused);
  expect(beforePublish).toHaveBeenCalledOnce();
  expect(sftp.rename).not.toHaveBeenCalled();
  expect(sftp.ext_openssh_rename).not.toHaveBeenCalled();
  expect([...files]).toEqual(overwrite ? [[destination, "old"]] : []);
});

it.each(["unsupported status", "unadvertised"])("moves the old target to a backup for unsupported extension (%s)", async mode => {
  files.set(destination, "old");
  if (mode === "unadvertised") sftp._extensions = {};
  await publish();
  expect(sftp.ext_openssh_rename).toHaveBeenCalledTimes(mode === "unadvertised" ? 0 : 1);
  expect([...files]).toEqual([[destination, "new"]]);
  expect(sftp.rename).toHaveBeenNthCalledWith(1, destination, expect.stringContaining(".vch-backup-"), expect.any(Function));
  expect(sftp.unlink).not.toHaveBeenCalledWith(destination, expect.anything());
});

it("uses the advertised POSIX rename without a backup when it succeeds", async () => {
  files.set(destination, "old");
  sftp.ext_openssh_rename.mockImplementationOnce((from, to, done) => {
    files.set(to, files.get(from)!);
    files.delete(from);
    done();
  });
  await publish();
  expect([...files]).toEqual([[destination, "new"]]);
  expect(sftp.rename).not.toHaveBeenCalled();
});

it.each([new SftpStatusError(3), new Error("unsupported local state")])("propagates other rename errors without moving the target", async error => {
  files.set(destination, "old");
  sftp.ext_openssh_rename.mockImplementationOnce((_from, _to, done) => done(error));
  await expect(publish()).rejects.toBe(error);
  expect(sftp.rename).not.toHaveBeenCalled();
  expect([...files]).toEqual([[destination, "old"]]);
});

it.each(["backup", "publish"])("keeps the old bytes on %s rename failure", async phase => {
  files.set(destination, "old");
  sftp.rename.mockImplementation((from: string, to: string, done: Done) => {
    if ((phase === "backup" && from === destination) || (phase === "publish" && from.includes(".vch-upload-"))) {
      return done(new Error("rename denied"));
    }
    renameExclusive(from, to, done);
  });
  await expect(publish()).rejects.toThrow("rename denied");
  expect([...files]).toEqual([[destination, "old"]]);
  expect(sftp.unlink).not.toHaveBeenCalledWith(destination, expect.anything());
});
