import { createHash } from "node:crypto";
import path from "node:path/posix";
import { execRemoteCommand } from "@/lib/ssh/client";
import { shellQuote } from "@/lib/shell-quote";
import { t } from "@/lib/i18n/service-translations";
import { resolveStorageRemotePath } from "./remote-containment";
import type { ResolvedStorageSshCredentials, StorageSshCredentialNode } from "@/lib/ssh/sftp-credentials";

type Proof = { current: string | null; legacy: string | null; birthKnown: boolean };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const timestamp = String.raw`\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{9} \+0000`;
const fields = new RegExp(`^([a-f0-9]+):(\\d+):(\\d+):(-|${timestamp}):(\\d+):(${timestamp})$`, "i");
// compat(remove by 2027-06-30): linked SFTP copies versioned before birth-time proofs compare against the old proof until their files are rewritten.
export const legacyLinkedSftpVersion = (version: string) => /^linked-sftp:(?:v1:)?[a-f0-9]{64}$/.test(version);
/** Storage ACLs treat backslash as a separator, including for POSIX nodes. */
export const isSftpChildName = (name: string) => !!name && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\") && !name.includes("\0");

/** One SSH request per index page. Only direct children of the verified physical cwd may be
 * probed; stat does not dereference a replacement symlink. Results are positional, never filenames. */
export async function probeLinkedSftpVersions(credentials: ResolvedStorageSshCredentials, directory: string, names: string[], legacy: boolean, signal?: AbortSignal) {
  const versions = new Map<string, Proof>();
  if (!names.length || credentials.windowsOpenSsh) return versions;
  if (!names.every(isSftpChildName)) throw new Error(t("backend.storagePath.illegalChars"));
  const command = [
    "export LC_ALL=C TZ=UTC", `cd -P -- ${shellQuote(directory)} && [ "$(pwd -P)" = ${shellQuote(directory)} ] || exit 1`,
    legacy ? "cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo -" : "echo -",
    `set -- ${names.map(name => shellQuote("./" + name)).join(" ")}`,
    // stat -f follows symlinks, so read the filesystem ID only on the pinned cwd. The
    // second stat uses lstat semantics; a child on another device cannot use the cwd's ID.
    `stat -f --printf='%i\\n' . && stat --printf='%f:%d:%i:%w:%s:%y\\n' -- . "$@" && echo VCH_STAT_END`,
  ].join("\n");
  const result = await execRemoteCommand({ ...credentials, timeout: 10_000, command, signal }).catch(() => null);
  signal?.throwIfAborted();
  if (result?.exitCode !== 0) return versions;
  const [boot, fsid, cwd, ...rows] = result.stdout.trimEnd().split("\n");
  const parent = fields.exec(cwd ?? "");
  if (!fsid || !/^[a-f0-9]+$/i.test(fsid) || !parent || (parseInt(parent[1]!, 16) & 0xf000) !== 0x4000 ||
      rows.pop() !== "VCH_STAT_END" || rows.length !== names.length) return versions;
  for (const [i, name] of names.entries()) {
    const match = fields.exec(rows[i]!);
    if (!match) continue;
    const [, mode, device, inode, birth, size, mtime] = match;
    if ((parseInt(mode!, 16) & 0xf000) !== 0x8000 || /^0+$/.test(inode!)) continue;
    const identity = `${inode}:${birth}:${size}:${mtime}`;
    versions.set(name, {
      birthKnown: birth !== "-",
      current: device !== parent[2] || /^0+$/.test(fsid) ? null : `linked-sftp:v2:${digest(`${fsid}:${identity}`)}`,
      // Unversioned rows are the original v1 wire format; it required a birth time.
      legacy: birth !== "-" && /^[\da-f-]{36}$/i.test(boot!) ? `linked-sftp:${digest(`${boot}\n${device}:${identity}`)}` : null,
    });
  }
  return versions;
}

/** Compare like with like. An unreadable proof must never attest the identity of a replacement. */
export function comparableLinkedSftpVersion(proof: Proof | undefined, expected?: string | null) {
  if (expected && legacyLinkedSftpVersion(expected)) {
    return expected.startsWith("linked-sftp:v1:") ? proof?.legacy?.replace("linked-sftp:", "linked-sftp:v1:") ?? null : proof?.legacy ?? null;
  }
  return proof?.current ?? null;
}

export async function linkedSftpVersion(node: StorageSshCredentialNode & { basePath: string }, relativePath: string, expected?: string | null) {
  const { credentials, remotePath } = await resolveStorageRemotePath(node, relativePath);
  const name = path.basename(remotePath);
  const proofs = await probeLinkedSftpVersions(credentials, path.dirname(remotePath), [name], !!expected && legacyLinkedSftpVersion(expected));
  return comparableLinkedSftpVersion(proofs.get(name), expected);
}
