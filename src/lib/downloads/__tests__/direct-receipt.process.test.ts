// @vitest-environment node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { probeDirectDownloadRemote } from "../reconcile";

vi.mock("@/lib/ssh/client", () => ({
  execRemoteCommand: async ({ command }: { command: string }) => promisify(execFile)("sh", ["-c", command]),
}));

it.skipIf(process.platform !== "linux")("adopts only the owner's non-writable legacy receipt for the published inode", async () => {
  const taskId = randomUUID(), dir = await mkdtemp(join(tmpdir(), "legacy-receipt-"));
  const file = join(dir, "f"), receipt = `/tmp/app-dl-${taskId}.pid.exit.publish`;
  const probe = () => probeDirectDownloadRemote({ taskId, pid: 123, legacyReceipt: true, targetPath: dir, fileName: "f", url: "https://fixture.invalid/f", sshParams: { host: "fixture", port: 22, username: "test" } });
  try {
    await writeFile(file, "old");
    const inode = await stat(file, { bigint: true });
    await writeFile(receipt, `${inode.dev}:${inode.ino}\n`, { mode: 0o600 });
    expect(await probe()).toMatchObject({ state: "COMPLETED", legacy: true, size: "3" });
    await chmod(receipt, 0o666); expect(await probe()).toEqual({ state: "UNVERIFIED" });
    await chmod(receipt, 0o600); await rename(file, file + ".old"); await writeFile(file, "new");
    expect(await probe()).toEqual({ state: "UNVERIFIED" });
    await rename(receipt, join(dir, "receipt")); await symlink(join(dir, "receipt"), receipt);
    expect(await probe()).toEqual({ state: "UNVERIFIED" });
  } finally { await rm(receipt, { force: true }); await rm(dir, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "linux")("requires a verified inode even when the transfer exited successfully", async () => {
  const taskId = randomUUID();
  const targetPath = await mkdtemp(join(tmpdir(), "direct-receipt-"));
  const output = join(targetPath, "file");
  const control = `/tmp/app-dl-${taskId}.start`;
  const exit = join(control, "exit");
  const probe = (requiresReceipt: boolean) => probeDirectDownloadRemote({ taskId, pid: null, targetPath, requiresReceipt,
    fileName: "file", url: "https://fixture.invalid/file", sshParams: { host: "fixture", port: 22, username: "fixture" } });
  try {
    await mkdir(control, { mode: 0o700 });
    await writeFile(output, "published");
    const file = await stat(output, { bigint: true });
    await writeFile(exit, "0\n");
    await writeFile(exit + ".publish", file.dev + ":" + file.ino + "\n");
    expect(await probe(true)).toMatchObject({ state: "COMPLETED", size: "9" });
    await rename(output, join(targetPath, "original"));
    await writeFile(output, "replacement");
    expect(await probe(false)).toEqual({ state: "UNVERIFIED" });
    await rm(exit + ".publish");
    expect(await probe(true)).toEqual({ state: "UNVERIFIED" });
    expect(await probe(false)).toEqual({ state: "UNVERIFIED" });
  } finally {
    await Promise.all([rm(targetPath, { recursive: true, force: true }), rm(control, { recursive: true, force: true })]);
  }
});
