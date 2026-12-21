/** @vitest-environment node */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BusinessError, ConflictError } from "@/lib/errors";
import { AGENT_FILE_MAX_BYTES } from "@/lib/ssh/client";
import { buildStorageFileDownloadUrl, writeStorageFileFromLocalPath } from "../../file-content";
import { deleteBackingObject } from "../../fs-backend";
import { getStorageDriver, type StorageFileNode } from "../index";
import { isStorageDriverName, storageDriverCapabilities, type StorageDriverName } from "../capabilities";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";

const ssh = vi.hoisted(() => ({
  connectSsh: vi.fn(), listRemoteDirectory: vi.fn(), createRemoteDirectory: vi.fn(),
  statRemoteEntry: vi.fn(), readRemoteFile: vi.fn(), writeRemoteFile: vi.fn(),
  deleteRemoteFile: vi.fn(), renameRemoteFile: vi.fn(), resolveRemoteRealPath: vi.fn(),
}));
const dav = vi.hoisted(() => ({
  stat: vi.fn(), stream: vi.fn(), writeStream: vi.fn(), rename: vi.fn(), delete: vi.fn(),
}));
const agent = vi.hoisted(() => ({
  callFileAgent: vi.fn(), getFileChannel: vi.fn(), recordVerifiedFileRead: vi.fn(),
}));

vi.mock("@/lib/ssh/client", async original => ({
  ...await original<typeof import("@/lib/ssh/client")>(), ...ssh,
}));
vi.mock("../../webdav-client", () => ({ createWebDavClient: () => dav }));
vi.mock("../../agent-file-queue", () => agent);

const bytes = Buffer.from("sample");
const entry = { name: "source", isDirectory: false, size: bytes.length, lastModifiedMs: 2000, etag: '"revision"' };
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
let root: string;
let uploadPath: string;
type Variant = StorageDriverName | "SFTP via Agent";

function nodeFor(variant: Variant): StorageFileNode {
  const command = variant === "SFTP via Agent";
  const driver = command ? "SFTP" : variant;
  return {
    id: "node", teamId: "team", driver, basePath: driver === "LOCAL" ? root : "/root",
    host: null, port: null, username: null, hostKeySha256: null,
    expectedRoot: driver === "AGENT" ? "paired" : undefined,
    server: driver === "SFTP" ? {
      id: "server", origin: "PLATFORM", teamId: "team", host: "server.example",
      port: 22, username: "user", hostKeySha256: "pin", connectionType: "PASSWORD",
      managementMode: "AGENT", operatingSystem: "LINUX", agentTokenHash: "identity",
      sshKey: null, password: command ? null : encryptServerPassword("fixture"),
    } : null,
  };
}

const end = vi.fn();
const rename = vi.fn();
const unlink = vi.fn();

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(path.join(tmpdir(), "storage-driver-"));
  uploadPath = path.join(root, "upload");
  await writeFile(uploadPath, "new");
  await writeFile(path.join(root, "source"), bytes);

  const attrs = { size: bytes.length, mtime: 2, isFile: () => true };
  const channel = {
    end: vi.fn(),
    open: (_name: string, _flags: string, done: (error: null, handle: Buffer) => void) => done(null, Buffer.from("handle")),
    fstat: (_handle: Buffer, done: (error: null, value: typeof attrs) => void) => done(null, attrs),
    stat: (_name: string, done: (error: null, value: typeof attrs) => void) => done(null, attrs),
    lstat: (name: string, done: (error: { code: number } | null, value?: typeof attrs) => void) =>
      name === "/root/source" ? done(null, attrs) : done({ code: 2 }),
    createReadStream: (_name: string, range: { start: number; end: number }) =>
      Readable.from([bytes.subarray(range.start, range.end + 1)]),
    createWriteStream: () => new Writable({ write(_chunk, _encoding, done) { done(); } }),
    rename, unlink,
  };
  rename.mockImplementation((_from, _to, done) => done(null));
  unlink.mockImplementation((_name, done) => done(null));
  ssh.connectSsh.mockResolvedValue({
    sftp: (done: (error: null, sftp: typeof channel) => void) => done(null, channel), end,
  });
  ssh.resolveRemoteRealPath.mockImplementation(async ({ remotePath }) => remotePath);
  ssh.statRemoteEntry.mockImplementation(async ({ remotePath }) => {
    if (remotePath !== "/root/source") throw { code: 2 };
    return { type: "file", size: bytes.length, modifyTime: entry.lastModifiedMs };
  });
  ssh.readRemoteFile.mockResolvedValue(bytes);
  ssh.deleteRemoteFile.mockResolvedValue(undefined);
  dav.stat.mockImplementation(async name => name === "source" ? entry : null);
  dav.stream.mockImplementation(async (_name, range) => new Response(bytes.subarray(range.start, range.end + 1)).body);
  dav.writeStream.mockImplementation(async (_name, body) => { await new Response(body).arrayBuffer(); });
  dav.rename.mockImplementation(async (_from, to, overwrite) => {
    if (to === "source" && !overwrite) throw new ConflictError("occupied");
    return 201;
  });
  dav.delete.mockResolvedValue(undefined);
  agent.getFileChannel.mockResolvedValue({ id: "channel" });
  agent.callFileAgent.mockImplementation(async (_id, _channel, request) => {
    switch (request.op) {
      case "stat":
        if (request.path !== "source") throw { code: "ENOENT" };
        return { entry };
      case "read": {
        const data = bytes.subarray(request.offset, request.offset + request.length);
        return { data: data.toString("base64"), digest: sha256(data) };
      }
      case "begin": return { offset: 0 };
      case "chunk": return { offset: request.offset + Buffer.from(request.data, "base64").length };
      case "publish": return { entry: { ...entry, etag: "published" } };
      case "delete": return {};
      default: throw new Error("unexpected file operation");
    }
  });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const variants: Variant[] = ["LOCAL", "SFTP", "SFTP via Agent", "WEBDAV", "AGENT"];

describe.each(variants)("%s storage contract", variant => {
  it("reports absence explicitly and keeps whole-file size for an inclusive range", async () => {
    const driver = getStorageDriver(nodeFor(variant));
    expect(await driver.stat("missing")).toBeNull();
    expect(await driver.stat("source")).toMatchObject({ size: bytes.length, isDirectory: false });
    const opened = await driver.stream("source", { start: 1, end: 3 });
    try {
      expect(opened.size).toBe(bytes.length);
      const chunks: Buffer[] = [];
      for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString()).toBe("amp");
    } finally {
      opened.close();
    }
    if (variant === "SFTP") expect(end).toHaveBeenCalledOnce();
  });

  it("publishes a create exactly once after journalling", async () => {
    const node = nodeFor(variant);
    const order: string[] = [];
    const onVersion = vi.fn();
    await writeStorageFileFromLocalPath(node, "target", uploadPath, {
      expectedVersion: null, onVersion,
      beforePublish: async () => { order.push("journal"); },
      onPublished: created => order.push(created ? "created" : "replaced"),
    });
    expect(order).toEqual(["journal", "created"]);
    if (variant === "LOCAL") expect(await readFile(path.join(root, "target"), "utf8")).toBe("new");
    if (variant === "SFTP") expect(rename).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(".vch-upload-"), "/root/target", expect.any(Function));
    if (variant === "SFTP via Agent") {
      expect(ssh.renameRemoteFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ newPath: "/root/target", noReplace: true }));
      expect(ssh.connectSsh).not.toHaveBeenCalled();
    }
    if (variant === "WEBDAV") expect(dav.rename).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(".vch-upload-"), "target", false, undefined);
    if (variant === "AGENT") {
      expect(agent.getFileChannel).toHaveBeenCalledWith("node", undefined, "paired");
      expect(agent.callFileAgent.mock.calls.map(call => call[2].op)).toEqual(["stat", "begin", "chunk", "publish"]);
      expect(agent.callFileAgent.mock.lastCall?.[2]).toMatchObject({ version: "absent", digest: sha256(Buffer.from("new")) });
      expect(onVersion).toHaveBeenCalledWith("published");
    }
  });

  it("cannot turn a create-only publication into an overwrite", async () => {
    const onPublished = vi.fn();
    await expect(getStorageDriver(nodeFor(variant)).publish("source", uploadPath, {
      expectedVersion: null, onPublished,
    })).rejects.toBeInstanceOf(ConflictError);
    expect(onPublished).not.toHaveBeenCalled();
    expect(ssh.writeRemoteFile).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, "source"))).toEqual(bytes);
  });

  it("refuses an already lost guard before reads, writes or staging", async () => {
    const driver = getStorageDriver(nodeFor(variant));
    const reason = new Error("guard expired");
    const signal = AbortSignal.abort(reason);
    const guard = { signal, assertHeld: () => signal.throwIfAborted() };
    const beforePublish = vi.fn();
    await expect(driver.write("target", bytes, guard.assertHeld)).rejects.toBe(reason);
    await expect(driver.writeBuffer("target", bytes, guard.assertHeld)).rejects.toBe(reason);
    await expect(driver.publish("target", uploadPath, { guard, beforePublish })).rejects.toBe(reason);
    expect(beforePublish).not.toHaveBeenCalled();
    expect(ssh.resolveRemoteRealPath).not.toHaveBeenCalled();
    expect(agent.getFileChannel).not.toHaveBeenCalled();
    expect(dav.writeStream).not.toHaveBeenCalled();
    expect((await readdir(root)).sort()).toEqual(["source", "upload"]);
  });

  it("propagates the exact lock loss after staging and never hands off publication", async () => {
    const loss = new AbortController();
    const reason = new Error("mutation connection lost");
    const guard = { signal: loss.signal, assertHeld: () => loss.signal.throwIfAborted() };
    const beforePublish = vi.fn(async () => { loss.abort(reason); });
    const onPublished = vi.fn();
    await expect(writeStorageFileFromLocalPath(nodeFor(variant), "target", uploadPath, {
      beforePublish, expectedVersion: null, guard, onPublished,
    })).rejects.toBe(reason);
    expect(beforePublish).toHaveBeenCalledOnce();
    expect(onPublished).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(ssh.renameRemoteFile).not.toHaveBeenCalled();
    expect(dav.rename).not.toHaveBeenCalled();
    expect(agent.callFileAgent.mock.calls.some(call => call[2].op === "publish")).toBe(false);
    if (variant === "LOCAL") expect(await readdir(root)).toEqual(["source"]);
    if (variant === "SFTP") expect(unlink).toHaveBeenCalledOnce();
    if (variant === "SFTP via Agent") expect(ssh.deleteRemoteFile).toHaveBeenCalledWith(expect.objectContaining({
      remotePath: ssh.writeRemoteFile.mock.lastCall?.[0].remotePath,
    }));
    if (variant === "WEBDAV") expect(dav.delete).toHaveBeenCalledWith(dav.writeStream.mock.lastCall?.[0]);
  });
});

it("exposes the effective transport without publishing credentials or changing the configured download route", () => {
  const native = getStorageDriver(nodeFor("SFTP"));
  const command = getStorageDriver(nodeFor("SFTP via Agent"));
  const paired = getStorageDriver(nodeFor("AGENT"));
  expect(native.capabilities).toMatchObject({ transport: "ssh", streaming: "native", recovery: "rename-backup" });
  expect(command.capabilities).toMatchObject({
    driver: "SFTP", transport: "command-agent", streaming: "bounded-buffer", versionStrength: "weak-stat",
    rootIdentity: "canonical-path", conditionalReplacement: "stat-before-write", recovery: "cleanup-stage",
  });
  expect(paired.capabilities).toMatchObject({
    transport: "file-agent", streaming: "verified-chunks", rootIdentity: "paired-root", recovery: "resume-chunks",
  });
  expect([native.healthTransport, command.healthTransport, paired.healthTransport]).toEqual(["SFTP", "Agent", "Agent"]);
  expect(JSON.stringify(native.capabilities)).not.toContain("fixture");
  expect(Object.values(storageDriverCapabilities).filter(item => item.supportsDirectAccess).map(item => item.driver)).toEqual(["SFTP"]);
  for (const variant of variants) {
    const node = nodeFor(variant);
    expect(buildStorageFileDownloadUrl(node, "a b")).toBe(getStorageDriver(node).capabilities.downloadEndpoint + "?nodeId=node&path=a+b");
  }
});

it("refuses an oversized command payload before attempting remote staging", async () => {
  await truncate(uploadPath, AGENT_FILE_MAX_BYTES + 1);
  await expect(getStorageDriver(nodeFor("SFTP via Agent")).publish("target", uploadPath)).rejects.toBeInstanceOf(BusinessError);
  expect(ssh.createRemoteDirectory).not.toHaveBeenCalled();
  expect(ssh.writeRemoteFile).not.toHaveBeenCalled();
});

it("passes the same ownership check to every file Agent mutation", async () => {
  const signal = new AbortController().signal;
  const guard = { signal, assertHeld: () => signal.throwIfAborted() };
  await getStorageDriver(nodeFor("AGENT")).publish("target", uploadPath, { guard });
  const mutations = agent.callFileAgent.mock.calls.filter(call => call[2].op !== "stat");
  expect(mutations.map(call => call[2].op)).toEqual(["begin", "chunk", "publish"]);
  for (const mutation of mutations) expect(mutation[3]).toBe(guard.assertHeld);
});

it("aborts a streaming WebDAV stage on signal loss before journalling", async () => {
  const loss = new AbortController();
  const guard = { signal: loss.signal, assertHeld: () => loss.signal.throwIfAborted() };
  const beforePublish = vi.fn();
  dav.writeStream.mockImplementationOnce(async (_name, body) => {
    loss.abort();
    await new Response(body).arrayBuffer();
  });
  await expect(getStorageDriver(nodeFor("WEBDAV")).publish("target", uploadPath, {
    guard, beforePublish,
  })).rejects.toMatchObject({ code: "ABORT_ERR" });
  expect(beforePublish).not.toHaveBeenCalled();
  expect(dav.rename).not.toHaveBeenCalled();
  expect(dav.delete).toHaveBeenCalledWith(dav.writeStream.mock.lastCall?.[0]);
});

it("keeps the command Agent overwrite guard ahead of the atomic writer", async () => {
  const loss = new AbortController();
  const guard = { signal: loss.signal, assertHeld: () => loss.signal.throwIfAborted() };
  const reason = new Error("lost before handoff");
  await expect(getStorageDriver(nodeFor("SFTP via Agent")).publish("source", uploadPath, {
    expectedVersion: "6:2000", guard, beforePublish: async () => loss.abort(reason),
  })).rejects.toBe(reason);
  expect(ssh.writeRemoteFile).not.toHaveBeenCalled();
  expect(ssh.renameRemoteFile).not.toHaveBeenCalled();
});

it("fails closed if the canonical SFTP path changes during staging", async () => {
  let resolutions = 0;
  ssh.resolveRemoteRealPath.mockImplementation(async ({ remotePath }) => {
    if (remotePath === "/root/target" && ++resolutions > 1) return "/outside/target";
    return remotePath;
  });
  const beforePublish = vi.fn();
  await expect(getStorageDriver(nodeFor("SFTP")).publish("target", uploadPath, { beforePublish })).rejects.toMatchObject({ status: 400 });
  expect(beforePublish).not.toHaveBeenCalled();
  expect(rename).not.toHaveBeenCalled();
  expect(unlink).toHaveBeenCalledOnce();
  expect(end).toHaveBeenCalledOnce();
});

it("preserves source and destination validators as distinct MOVE conditions", async () => {
  const driver = getStorageDriver(nodeFor("WEBDAV"));
  await driver.renameIfVersion!("source", "held", entry.etag);
  expect(dav.rename).toHaveBeenCalledWith("source", "held", false, undefined, entry.etag);
  await driver.publish("source", uploadPath, { expectedVersion: entry.etag });
  expect(dav.rename).toHaveBeenLastCalledWith(expect.stringContaining(".vch-upload-"), "source", true, entry.etag);
});

it("keeps version-bound Agent deletion separate from recursive WebDAV DELETE", async () => {
  const options = { relativePath: "source", isDirectory: false, tolerateMissing: false };
  await deleteBackingObject({ ...options, storageNode: nodeFor("AGENT"), expectedRoot: "recorded", version: entry.etag });
  expect(agent.getFileChannel).toHaveBeenCalledWith("node", undefined, "recorded");
  expect(agent.callFileAgent.mock.lastCall?.[2]).toMatchObject({ op: "delete", version: entry.etag, recursive: false });
  await expect(deleteBackingObject({
    ...options, storageNode: nodeFor("WEBDAV"), isDirectory: true, emptyOnly: true,
  })).rejects.toBeInstanceOf(ConflictError);
  expect(dav.delete).not.toHaveBeenCalled();
});

it.each(["UNKNOWN", "constructor", "__proto__"])("refuses an unregistered driver %s", driver => {
  expect(isStorageDriverName(driver)).toBe(false);
  expect(() => getStorageDriver({ ...nodeFor("LOCAL"), driver })).toThrow(BusinessError);
});
