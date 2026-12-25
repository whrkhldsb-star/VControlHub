// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const roots: string[] = [];

afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
  vi.resetModules();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function windowsRootWithTar() {
  const root = await mkdtemp(path.join(os.tmpdir(), "system-root-"));
  roots.push(root);
  await mkdir(path.join(root, "System32"));
  await writeFile(path.join(root, "System32", "tar.exe"), "");
  return root;
}

it("[P3-12] archives with Windows' own tar, which reads drive paths, before a GNU tar on PATH", async () => {
  const root = await windowsRootWithTar();
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  vi.stubEnv("SystemRoot", root);
  vi.stubEnv("TAR_BIN", "");
  const { findTar } = await import("../lib/backup-common.mjs");
  expect(await findTar()).toBe(path.join(root, "System32", "tar.exe"));
});

it("keeps TAR_BIN first, and looks on PATH elsewhere", async () => {
  const root = await windowsRootWithTar();
  vi.stubEnv("SystemRoot", root);
  vi.stubEnv("TAR_BIN", "/opt/tar");
  expect(await (await import("../lib/backup-common.mjs")).findTar()).toBe("/opt/tar");
  vi.resetModules();
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  vi.stubEnv("TAR_BIN", "");
  expect(await (await import("../lib/backup-common.mjs")).findTar()).not.toBe(path.join(root, "System32", "tar.exe"));
});
