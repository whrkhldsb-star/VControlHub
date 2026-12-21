// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { Server, type Connection } from "ssh2";
import { generateEd25519KeyPair } from "@/test/helpers/ssh-keygen";
import { closeSshPool, resolveRemoteRealPath } from "@/lib/ssh/client";
import { prisma } from "@/lib/db";
import { syncLocalDirectoryEntries } from "@/lib/storage/local-sync";
import { getSftpSyncNode, syncSftpDirectoryEntries } from "@/lib/storage/sftp-sync";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { probeLinkedSftpVersions } from "@/lib/storage/linked-sftp-version";
import { scanMediaFromFileEntries } from "@/lib/media/service";
import { countMediaItems } from "@/lib/media/library-query";
import { publishLinkedCopy, rollbackLinkedCopy } from "../linked-copy";
import { indexLinkedStorageImage } from "../linked-storage";
import { DELETE } from "@/app/api/images/[id]/route";
import { POST } from "@/app/api/images/batch/route";
import { POST as directUpload } from "@/app/api/images/upload/route";
import { POST as finishUpload } from "@/app/api/images/upload/[id]/complete/route";
import { GET as mediaStream } from "@/app/api/media/[id]/stream/route";
import { appendMediaUploadChunk } from "@/lib/upload/service";
import { initMediaUploadSession } from "@/lib/storage/upload-session";
import type { SessionPayload } from "@/lib/auth/session";

const session: SessionPayload = { userId: randomUUID(), username: "fixture", roles: ["admin"], currentTeamId: randomUUID(), mustChangePassword: false };
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session }) }));
const fixture = vi.hoisted(() => ({ variants: "" }));
vi.mock(import("@/lib/image-bed/constants"), async (original) => ({
  ...await original(), get UPLOAD_DIR() { return fixture.variants; },
}));

// The subsystem, files, stat fields and proof command are real. A fixture boot ID permits a
// simulated reboot without changing the underlying filesystem (MSYS also lacks Linux's boot_id).
const windows = process.platform === "win32";
const gitUsr = join(process.env.ProgramFiles ?? "C:/Program Files", "Git", "usr");
const subsystem = (windows ? [join(gitUsr, "lib/ssh/sftp-server.exe")] :
  ["/usr/lib/openssh/sftp-server", "/usr/libexec/openssh/sftp-server", "/usr/lib/ssh/sftp-server"]).find(existsSync);

async function sftpFixture(sandbox: string) {
  const basePath = windows ? execFileSync(join(gitUsr, "bin/cygpath.exe"), ["-au", sandbox], { encoding: "utf8" }).trim() : sandbox;
  const keys = generateEd25519KeyPair(), password = randomUUID(), username = "fixture";
  const clients = new Set<Connection>(), diagnostics: string[] = [];
  const capabilities = { shell: true, boot: randomUUID() };
  const ssh = new Server({ hostKeys: [keys.private] }, client => {
    clients.add(client); client.on("close", () => clients.delete(client)); client.on("error", e => diagnostics.push(e.message));
    client.on("authentication", ctx => ctx.method === "password" && ctx.username === username && ctx.password === password ? ctx.accept() : ctx.reject());
    client.on("ready", () => client.on("session", accept => {
      const session = accept();
      session.on("subsystem", (open, reject, { name }) => {
        if (name !== "sftp") return reject();
        const channel = open(), child = spawn(subsystem!, ["-e", "-l", "DEBUG"], { cwd: sandbox,
          ...(windows && { env: { ...process.env, PATH: `${join(gitUsr, "bin")};${process.env.PATH}` } }) });
        channel.pipe(child.stdin); child.stdout.pipe(channel, { end: false });
        child.stdin.on("error", () => {}); child.stderr.on("data", data => diagnostics.push(String(data))); channel.on("error", (e: Error) => diagnostics.push(e.message));
        channel.on("close", () => child.kill());
        child.on("close", code => { if (!channel.destroyed) { channel.exit(code ?? 1); channel.end(); } });
      });
      session.on("exec", (open, reject, { command }) => {
        const files = /^set -- ((?:'\.\/[\w.-]+' ?)+)$/m.exec(command);
        if (!capabilities.shell || !command.includes(`cd -P -- '${basePath}'`) || !files) return reject();
        const channel = open();
        try {
          const script = command.replace("cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo -", `echo ${capabilities.boot}`);
          channel.write(execFileSync(windows ? join(gitUsr, "bin/sh.exe") : "/bin/sh", ["-c", script], { cwd: sandbox,
            env: { ...process.env, ...(windows && { PATH: `${join(gitUsr, "bin")};${process.env.PATH}` }) } })); channel.exit(0);
        } catch { channel.exit(1); }
        channel.end();
      });
    }));
  });
  await new Promise<void>(resolve => ssh.listen(0, "127.0.0.1", resolve));
  const port = (ssh.address() as { port: number }).port;
  const hostKeySha256 = "SHA256:" + createHash("sha256").update(Buffer.from(keys.public.split(" ")[1]!, "base64")).digest("base64").replace(/=+$/, "");
  return { basePath, capabilities, diagnostics, login: { host: "127.0.0.1", port, hostKeySha256, username, password, connectionType: "PASSWORD" as const },
    close: async () => { await closeSshPool(); for (const client of clients) client.end(); await new Promise<void>(done => ssh.close(() => done())); } };
}

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("linked image inventory and delete handlers", () => {
  const teamId = session.currentTeamId!;
  const node = { id: randomUUID(), driver: "LOCAL" as const, basePath: "", teamId, name: "Images" };
  const bytes = Buffer.from("same image bytes"), checksum = createHash("sha256").update(bytes).digest("hex");
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "linked-images-"));
    await writeFile(join(root, "fixture-original"), bytes);
    node.basePath = join(root, "linked"); await mkdir(node.basePath);
    fixture.variants = join(root, "variants"); vi.stubEnv("MEDIA_UPLOAD_TMP_DIR", join(root, "chunks"));
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.create({ data: { id: session.userId, username: session.userId, passwordHash: "fixture" } });
    await prisma.storageNode.create({ data: node });
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: session.userId } });
    await prisma.mediaItem.deleteMany({ where: { storageNodeId: node.id } });
    await prisma.user.deleteMany({ where: { id: session.userId } });
    await prisma.storageNode.deleteMany({ where: { id: node.id } });
    await prisma.team.deleteMany({ where: { id: teamId } });
    vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true });
  });
  async function upload(filename: string, source?: string) {
    const storageKey = randomUUID() + ".png", relativePath = source ?? storageKey;
    const storageVersion = source ? null : await publishLinkedCopy({ ...node, host: null, port: null, username: null, hostKeySha256: null, server: null }, relativePath, join(root, "fixture-original"));
    const image = await prisma.imageUpload.create({ data: { filename, storageKey, relativePath, storageNodeId: node.id,
      teamId, userId: session.userId, sizeBytes: bytes.length, checksum, mimeType: "image/png", isPublic: false } });
    if (!source) await indexLinkedStorageImage({ imageId: image.id, createdAt: image.createdAt, storageNodeId: node.id,
      relativePath, originalName: filename, mimeType: image.mimeType, size: bytes.length, checksum, storageVersion });
    return { id: image.id, relativePath, createdAt: image.createdAt };
  }
  const single = (id: string) => DELETE(new Request("http://local/api/images/" + id, { method: "DELETE" }), { params: Promise.resolve({ id }) });
  const batch = (ids: string[]) => POST(new Request("http://local/api/images/batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "delete", ids }) }));
  async function direct(storageNodeId: string, name: string, png: Buffer): Promise<string> {
    const data = new FormData(); data.set("file", new Blob([Uint8Array.from(png)], { type: "image/png" }), name); data.set("storageNodeId", storageNodeId);
    const request = new Request("http://local/api/images/upload", { method: "POST", body: data });
    request.headers.set("content-length", String((await request.clone().arrayBuffer()).byteLength));
    const result = await directUpload(request);
    expect(result.status, await result.clone().text()).toBe(201); return (await result.json()).id;
  }
  it.each(["direct", "chunked"])("keeps the %s upload searchable after inventory and removes it from storage and playback", async mode => {
    const name = `Trip to the lake ${mode}.png`;
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#1ba264" } }).png().toBuffer();
    let id: string;
    if (mode === "direct") {
      id = await direct(node.id, name, png);
    } else {
      const parts = await initMediaUploadSession({ userId: session.userId, session, filename: name, mimeType: "image/png", totalSize: png.length,
        chunkSize: png.length, storageNodeId: node.id, imageDestination: true });
      await appendMediaUploadChunk({ userId: session.userId, teamId, sessionId: parts.id, index: 0, size: png.length, buffer: png });
      const result = await finishUpload(new Request("http://local/api/images/upload/" + parts.id + "/complete", { method: "POST" }), { params: Promise.resolve({ id: parts.id }) });
      expect(result.status, await result.clone().text()).toBe(200); id = (await result.json()).image.id;
    }
    const image = await prisma.imageUpload.findUniqueOrThrow({ where: { id } });
    expect((await syncLocalDirectoryEntries({ node })).errors).toEqual([]);
    await scanMediaFromFileEntries(undefined, session);
    expect(await countMediaItems({ q: name, session })).toBe(1);
    expect(await prisma.fileEntry.findUnique({ where: { id } })).toMatchObject({ name, checksumSha256: image.checksum, storageVersion: expect.stringMatching(/^linked-local:/), updatedAt: image.createdAt });
    const item = await prisma.mediaItem.findFirstOrThrow({ where: { fileEntryId: id } });
    const stream = () => mediaStream(new Request(`http://local/api/media/${item.id}/stream`), { params: Promise.resolve({ id: item.id }) });
    const live = await stream(); expect(live.status).toBe(200); expect(Buffer.from(await live.arrayBuffer())).toEqual(png);
    expect((await (mode === "direct" ? single(id) : batch([id]))).status).toBe(200);
    expect((await stream()).status).toBe(404);
    await expect(stat(join(node.basePath, image.relativePath!))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await prisma.mediaItem.count({ where: { fileEntryId: image.id } })).toBe(0);
    expect(await prisma.fileEntry.count({ where: { id: image.id } })).toBe(0);
  });
  it("reports a same-byte replacement and does not report or remove a published source", async () => {
    const image = await upload("Keep replacement.png"), dest = join(node.basePath, image.relativePath);
    const original = await stat(dest);
    await rename(dest, dest + ".held");
    await writeFile(dest, bytes); await utimes(dest, original.atime, original.mtime);
    const source = "my-photo.png";
    await writeFile(join(node.basePath, source), bytes);
    const unowned = await upload(source, source);
    const response = await batch([image.id, unowned.id]);
    expect(response.status).toBe(207);
    expect(await response.json()).toMatchObject({ deleted: 2, linkedCleanupFailures: [image.id], cleanupPending: true });
    expect(await readFile(dest)).toEqual(bytes);
    expect(await readFile(join(node.basePath, source))).toEqual(bytes);
  });
  it("returns a partial result for a legacy association with no physical generation", async () => {
    const image = await upload("legacy.png");
    await prisma.fileEntry.update({ where: { id: image.id }, data: { storageVersion: null, updatedAt: image.createdAt } });
    const result = await single(image.id);
    expect(result.status).toBe(207);
    expect(await result.json()).toMatchObject({ cleanupPending: true, deleted: true });
    expect(await readFile(join(node.basePath, image.relativePath))).toEqual(bytes);
  });
  it("rolls back only its own published copy after a failed upload", async () => {
    const local = { ...node, host: null, port: null, username: null, hostKeySha256: null, server: null };
    const name = "rollback.png", dest = join(node.basePath, name);
    await rollbackLinkedCopy(local, name, await publishLinkedCopy(local, name, join(root, "fixture-original")));
    await expect(stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
    const version = await publishLinkedCopy(local, name, join(root, "fixture-original"));
    await rename(dest, dest + ".saved"); await writeFile(dest, bytes);
    await expect(rollbackLinkedCopy(local, name, version)).rejects.toThrow();
    expect(await readFile(dest)).toEqual(bytes);
  });

  it.skipIf(!subsystem || (!windows && process.platform !== "linux"))("removes a proven SFTP generation, preserving its replacement and a subsystem-only upload", async () => {
    const sandbox = await realpath(await mkdtemp(join(root, "sftp-")));
    const peer = await sftpFixture(sandbox), serverId = randomUUID(), storageNodeId = randomUUID();
    try {
      const path = await resolveRemoteRealPath({ ...peer.login, remotePath: peer.basePath }).catch(cause => { throw new Error(`${cause}; ${peer.diagnostics.join("; ")}`); });
      expect(path).toBe(peer.basePath);
      await prisma.server.create({ data: { id: serverId, name: "SFTP fixture", teamId, ...peer.login, password: encryptServerPassword(peer.login.password) } });
      await prisma.storageNode.create({ data: { id: storageNodeId, serverId, teamId, name: "SFTP images", driver: "SFTP", basePath: peer.basePath } });
      const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#228844" } }).png().toBuffer();
      const syncNode = (await getSftpSyncNode(storageNodeId))!;
      for (const mode of ["unchanged", "legacy", "legacy-upgrade", "legacy-after-reboot", "replacement", "subsystem-only"]) {
        peer.capabilities.shell = mode !== "subsystem-only";
        const id = await direct(storageNodeId, mode + ".png", png);
        const entry = await prisma.fileEntry.findUniqueOrThrow({ where: { id } });
        expect(entry.storageVersion).toEqual(peer.capabilities.shell ? expect.stringMatching(/^linked-sftp:v2:/) : null);
        const dest = join(sandbox, entry.relativePath);
        if (mode.startsWith("legacy")) {
          const proofs = await probeLinkedSftpVersions(resolveStorageSshCredentials(syncNode), peer.basePath, [entry.relativePath], true);
          const legacy = proofs.get(entry.relativePath)?.legacy;
          expect(legacy).toMatch(/^linked-sftp:[a-f0-9]{64}$/);
          await prisma.fileEntry.update({ where: { id }, data: { storageVersion: legacy!, updatedAt: entry.updatedAt } });
        }
        if (mode === "legacy-upgrade") expect((await syncSftpDirectoryEntries({ node: syncNode })).errors).toEqual([]);
        if (mode !== "legacy") peer.capabilities.boot = randomUUID();
        if (mode === "legacy-after-reboot") {
          expect((await syncSftpDirectoryEntries({ node: syncNode })).partial).toBe(true);
          expect(await prisma.fileEntry.findUnique({ where: { id } })).toMatchObject({ name: mode + ".png", updatedAt: entry.updatedAt, checksumSha256: entry.checksumSha256 });
        }
        if (mode === "unchanged" || mode === "legacy-upgrade") {
          expect((await syncSftpDirectoryEntries({ node: syncNode })).errors).toEqual([]);
          expect(await prisma.fileEntry.findUnique({ where: { id } })).toMatchObject({ name: mode + ".png", storageVersion: entry.storageVersion, updatedAt: entry.updatedAt, checksumSha256: entry.checksumSha256 });
        }
        if (mode === "replacement") { await rename(dest, dest + ".held"); await writeFile(dest, png); }
        const result = await single(id);
        const removed = ["unchanged", "legacy", "legacy-upgrade"].includes(mode);
        expect(result.status, await result.clone().text()).toBe(removed ? 200 : 207);
        if (removed) await expect(stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
        else { expect(await readFile(dest)).toEqual(png); expect(await result.json()).toMatchObject({ cleanupPending: true }); }
      }
    } catch (cause) {
      throw new Error(`${cause}\n${peer.diagnostics.slice(-80).join("")}`, { cause });
    } finally {
      await peer.close(); await prisma.storageNode.deleteMany({ where: { id: storageNodeId } }); await prisma.server.deleteMany({ where: { id: serverId } });
    }
  }, 120_000);
});
