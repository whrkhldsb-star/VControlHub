import type { SFTPWrapper } from "ssh2";
import { BusinessError } from "@/lib/errors";
import { FileSystemError } from "@/lib/errors/adapters";
import { shellQuote } from "@/lib/shell-quote";
import { usesAgentOnly, type SshConnectionParams } from "./client-connection";
import { execAgentOnly, pythonCommand, withSftpChannel } from "./client-file-transport";
import { execCommandOnClient, withReusableSshClient } from "./client-session";
import { NO_REPLACE_RENAME_PYTHON } from "./rename-exclusive";

function sftpMkdir(sftp: SFTPWrapper, remotePath: string, acceptExisting: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (mkdirErr) => {
      if (!mkdirErr) {
        resolve();
        return;
      }
      // SSH_FX_FAILURE (code 4) is a GENERIC failure. Many servers return it for
      // "already exists", but a real fault (e.g. permission, parent missing)
      // also surfaces as 4 — blindly resolving would mask it. Confirm the path
      // is actually an existing directory before treating it as success.
      const sshErr = mkdirErr as { code?: number };
      if (sshErr.code === 4 || sshErr.code === 11) {
        sftp.stat(remotePath, (statErr, stats) => {
          if (!statErr && stats.isDirectory()) {
            if (acceptExisting) resolve();
            else reject(new FileSystemError("EEXIST", "Directory already exists"));
          } else {
            reject(mkdirErr); // genuine failure → surface the original error
          }
        });
        return;
      }
      reject(mkdirErr);
    });
  });
}

function buildRemoteDirectoryChain(remotePath: string) {
  const normalized = remotePath.replace(/\/+$/, "") || "/";
  if (normalized === "/") return ["/"];

  const segments = normalized.split("/").filter(Boolean);
  const isAbsolute = normalized.startsWith("/");
  const paths: string[] = [];
  let current = isAbsolute ? "" : ".";

  for (const segment of segments) {
    current = current === "" ? `/${segment}` : `${current}/${segment}`;
    paths.push(current);
  }

  return paths;
}

export async function createRemoteDirectory(input: SshConnectionParams & { remotePath: string; recursive?: boolean }): Promise<void> {
  if (usesAgentOnly(input)) {
    const source = input.recursive
      ? "import os,sys\nos.makedirs(sys.argv[1],exist_ok=True)"
      : `import os,stat,sys
try:
 os.mkdir(sys.argv[1])
except FileExistsError:
 if not stat.S_ISDIR(os.lstat(sys.argv[1]).st_mode): raise
 print("existing-directory")`;
    const result = await execAgentOnly(input, pythonCommand(source, [input.remotePath]));
    if (result.stdout.trim() === "existing-directory") throw new FileSystemError("EEXIST", "Directory already exists");
    return;
  }
  await withReusableSshClient(input, async (client) => {
    try {
      await withSftpChannel(client, async (sftp) => {
        const paths = input.recursive ? buildRemoteDirectoryChain(input.remotePath) : [input.remotePath];
        for (const remotePath of paths) {
          await sftpMkdir(sftp, remotePath, input.recursive !== false);
        }
      }, input.signal);
    } catch (sftpError) {
      input.signal?.throwIfAborted();
      if (!input.recursive) throw sftpError;
      const result = await execCommandOnClient(
        client,
        `mkdir -p -- ${shellQuote(input.remotePath)}`,
        30_000,
      );
      if (result.exitCode && result.exitCode !== 0) {
        throw new BusinessError(
          result.stderr ||
            result.stdout ||
            (sftpError instanceof Error
              ? sftpError.message
              : "Remote directory creation failed"),
        );
      }
    }
  });
}

/**
 * Recursively delete a remote directory tree over one SFTP channel: depth-first
 * unlink files / rmdir subdirs, then rmdir the root. Matches the LOCAL driver's
 * `rm(recursive:true)` so a directory delete removes its contents instead of
 * leaving them orphaned on disk after the index was already soft-deleted.
 */
function sftpRemoveRecursive(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    sftp.readdir(remotePath, async (readErr, entries) => {
      if (readErr) {
        // Not a readable directory (or already gone) — try a plain rmdir.
        sftp.rmdir(remotePath, (rmdirErr) => (rmdirErr ? reject(rmdirErr) : resolve()));
        return;
      }
      try {
        for (const entry of entries) {
          if (entry.filename === "." || entry.filename === "..") continue;
          const childPath = `${remotePath.replace(/\/+$/, "")}/${entry.filename}`;
          const attrs = entry.attrs;
          const isDir = (attrs.mode! & 0o170000) === 0o040000;
          if (isDir) {
            await sftpRemoveRecursive(sftp, childPath);
          } else {
            await new Promise<void>((res, rej) =>
              sftp.unlink(childPath, (e) => (e ? rej(e) : res())),
            );
          }
        }
        sftp.rmdir(remotePath, (rmdirErr) => (rmdirErr ? reject(rmdirErr) : resolve()));
      } catch (walkError) {
        reject(walkError);
      }
    });
  });
}

export async function deleteRemoteFile(input: SshConnectionParams & { remotePath: string; isDirectory?: boolean; emptyOnly?: boolean }): Promise<void> {
  if (usesAgentOnly(input)) {
    const remove = input.isDirectory ? (input.emptyOnly ? "os.rmdir" : "shutil.rmtree") : "os.unlink";
    const source = `import errno,os,shutil,sys
p=sys.argv[1]
try:
 ${remove}(p)
except FileNotFoundError:
 if os.path.lexists(p): raise
 print("missing")
except OSError as e:
 if e.errno not in (errno.EEXIST, errno.ENOTEMPTY): raise
 print("not-empty")`;
    const result = await execAgentOnly(input, pythonCommand(source, [input.remotePath]));
    if (result.stdout.trim() === "not-empty") throw new FileSystemError("ENOTEMPTY", "Directory not empty");
    if (result.stdout.trim() === "missing") throw new FileSystemError("ENOENT", "No such file");
    return;
  }
  await withReusableSshClient(input, async (client) => {
    await withSftpChannel(client, (sftp) => new Promise<void>((resolve, reject) => {
        if (input.isDirectory && input.emptyOnly) {
          sftp.rmdir(input.remotePath, (err) => {
            if (!err) return resolve();
            // SFTP v3 often reports a generic FAILURE for a nonempty directory.
            if ((err as { code?: number }).code !== 4) return reject(err);
            sftp.readdir(input.remotePath, (readErr, rows) => {
              if (readErr || !rows.some(row => row.filename !== "." && row.filename !== "..")) return reject(err);
              reject(new FileSystemError("ENOTEMPTY", "Directory not empty"));
            });
          });
        } else if (input.isDirectory) {
          // Recursively remove the whole tree (contents + directory) so the
          // physical delete matches the recursive index soft-delete. Previously
          // a non-empty directory was rejected, leaving files orphaned on disk
          // while the UI showed them as deleted.
          sftpRemoveRecursive(sftp, input.remotePath).then(resolve, reject);
        } else {
          sftp.unlink(input.remotePath, (unlinkErr) => {
            if (unlinkErr) reject(unlinkErr);
            else resolve();
          });
        }
    }), input.signal);
  });
}

export async function renameRemoteFile(input: SshConnectionParams & { oldPath: string; newPath: string; noReplace?: boolean }): Promise<void> {
  if (usesAgentOnly(input)) {
    const source = input.noReplace ? NO_REPLACE_RENAME_PYTHON : "import os,sys\nos.rename(sys.argv[1],sys.argv[2])";
    await execAgentOnly(input, pythonCommand(source, [input.oldPath, input.newPath]));
    return;
  }
  await withReusableSshClient(input, async (client) => {
    await withSftpChannel(client, (sftp) => new Promise<void>((resolve, reject) => {
        sftp.rename(input.oldPath, input.newPath, (renameErr) => {
          if (renameErr) reject(renameErr);
          else resolve();
        });
    }), input.signal);
  });
}
