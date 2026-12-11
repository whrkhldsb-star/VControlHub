import { createHash } from "node:crypto";
import { execRemoteCommand } from "@/lib/ssh/client";
import { shellQuote } from "@/lib/shell-quote";
import { resolveStorageRemotePath } from "./remote-containment";
import type { ResolvedStorageSshCredentials, StorageSshCredentialNode } from "./ssh-credentials";

/** A listing's second-resolution mtime cannot distinguish a replacement. Upload, inventory and
 * cleanup compare the same generation, including the filesystem identity and high-resolution stat. */
export async function linkedSftpVersion(node: StorageSshCredentialNode & { basePath: string }, relativePath: string, resolved?: ResolvedStorageSshCredentials) {
  const { credentials, remotePath } = await resolveStorageRemotePath(node, relativePath, { credentials: resolved });
  if (credentials.windowsOpenSsh) return null;
  // Subsystem-only servers can publish images, but cannot prove the generation for cleanup.
  const result = await execRemoteCommand({ ...credentials, timeout: 10_000, command:
    `export LC_ALL=C TZ=UTC; cat /proc/sys/kernel/random/boot_id && stat --printf='%d:%i:%w:%s:%y' -- ${shellQuote(remotePath)}` }).catch(() => null);
  if (result?.exitCode !== 0 || !/^[\da-f-]{36}\n\d+:\d+:\d{4}-/i.test(result.stdout)) return null;
  return `linked-sftp:${createHash("sha256").update(result.stdout).digest("hex")}`;
}
