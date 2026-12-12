import type { Client, FileEntryWithStats } from "ssh2";
import { BusinessError } from "@/lib/errors";
import { FileSystemError } from "@/lib/errors/adapters";
import { t } from "@/lib/i18n/service-translations";
import { usesAgentOnly, type SshConnectionParams } from "./client-connection";
import { execAgentOnly, pythonCommand, withSftpChannel } from "./client-file-transport";
import { withReusableSshClient } from "./client-session";
import { sftpRequest } from "./sftp-operations";
import { isInsideRoot } from "./sftp-root";

export type SftpListEntry = {
 name: string;
 longname: string;
 /** The entry itself (lstat): a symbolic link is "other", never followed. */
 type: "file" | "directory" | "other";
 /** The entry is a symbolic link; `type` still describes the link, not its target. */
 symlink?: boolean;
 size: number;
 modifyTime: number;
 accessTime: number;
};

export type SftpStatEntry = {
  mode: number;
  size: number;
  type: "file" | "directory" | "other";
  modifyTime: number;
  accessTime: number;
};

async function sftpReaddir(client: Client, remotePath: string, limit: number, signal?: AbortSignal) {
  return withSftpChannel(client, async sftp => {
    const handle = await sftpRequest<Buffer>(done => sftp.opendir(remotePath, done));
    const entries: SftpListEntry[] = [];
    let bytes = 0;
    // Closing the subsystem also releases its directory handle on a timeout.
    for (;;) {
      const batch = await sftpRequest<FileEntryWithStats[]>(done => sftp.readdir(handle, done)).catch(error => {
        if (error?.code === 1) return null; // SSH_FX_EOF
        throw error;
      });
      if (!batch) return { entries, truncated: false };
      for (const { filename: name, longname, attrs } of batch) {
        if (name === "." || name === "..") continue;
        bytes += Buffer.byteLength(name) + Buffer.byteLength(longname) + 96;
        if (entries.length >= limit || bytes > 4 * 1024 * 1024) return { entries, truncated: true };
        entries.push({ name, longname, type: attrs.isDirectory() ? "directory" : attrs.isFile() ? "file" : "other",
          symlink: (attrs.mode & 0o170000) === 0o120000, size: attrs.size, modifyTime: attrs.mtime * 1000, accessTime: attrs.atime * 1000 });
      }
    }
  }, signal);
}

/** Entries an Agent-only listing returns when the caller names no limit (its output has to fit one job result). */
const AGENT_LIST_LIMIT = 10_000;

type DirectoryInput = SshConnectionParams & {
  remotePath: string;
  maxEntries?: number;
  /**
   * The caller acts on what is NOT in the list (sync and stale-entry checks soft-delete the rest), so a list the
   * Agent had to cut short is an error rather than a smaller directory.
   */
  requireComplete?: boolean;
};
export async function listRemoteDirectory(input: DirectoryInput): Promise<SftpListEntry[]> {
  const { entries, truncated } = await listRemoteDirectoryPage(input);
  if (truncated && (input.requireComplete || (!usesAgentOnly(input) && input.maxEntries === undefined))) {
    throw new BusinessError(t("backend.sftp.directoryListingTruncated", { limit: String(input.maxEntries ?? AGENT_LIST_LIMIT) }));
  }
  return entries;
}

export async function listRemoteDirectoryPage(input: DirectoryInput) {
  const limit = Math.min(input.maxEntries ?? AGENT_LIST_LIMIT, AGENT_LIST_LIMIT);
  if (usesAgentOnly(input)) {
    const source = `import itertools,json,os,stat,sys
p=sys.argv[1]; limit=int(sys.argv[2]); out=[]
try:
 with os.scandir(p) as directory: entries=list(itertools.islice(directory,limit+1))
except FileNotFoundError:
 print('null'); sys.exit(0)
for entry in entries[:limit]:
 name=entry.name; s=entry.stat(follow_symlinks=False); mode=s.st_mode
 kind='directory' if stat.S_ISDIR(mode) else ('file' if stat.S_ISREG(mode) else 'other')
 out.append({'name':name,'longname':name,'type':kind,'symlink':stat.S_ISLNK(mode),'size':s.st_size,'modifyTime':int(s.st_mtime*1000),'accessTime':int(s.st_atime*1000)})
print(json.dumps({'total':len(entries),'entries':out},ensure_ascii=False))`;
    const result = await execAgentOnly(input, pythonCommand(source, [input.remotePath, String(limit)]));
    const listing = JSON.parse(result.stdout) as { total: number; entries: SftpListEntry[] } | null;
    if (listing === null) throw new FileSystemError("ENOENT", "No such directory");
    return { entries: listing.entries, truncated: listing.total > listing.entries.length };
  }
  return withReusableSshClient(input, client => sftpReaddir(client, input.remotePath, limit, input.signal));
}

export async function statRemoteEntry(input: SshConnectionParams & { remotePath: string }): Promise<SftpStatEntry> {
  if (usesAgentOnly(input)) {
    const source = `import json,os,stat,sys
try:
 s=os.lstat(sys.argv[1])
except FileNotFoundError:
 print("null")
else:
 m=s.st_mode
 kind='directory' if stat.S_ISDIR(m) else ('file' if stat.S_ISREG(m) else 'other')
 print(json.dumps({'mode':m,'size':s.st_size,'type':kind,'modifyTime':int(s.st_mtime*1000),'accessTime':int(s.st_atime*1000)}))`;
    const result = await execAgentOnly(input, pythonCommand(source, [input.remotePath]));
    const entry = JSON.parse(result.stdout) as SftpStatEntry | null;
    if (entry === null) throw new FileSystemError("ENOENT", "No such file");
    return entry;
  }
  return withReusableSshClient(input, async (client) => {
    return withSftpChannel(client, (sftp) => new Promise<SftpStatEntry>((resolve, reject) => {
        sftp.lstat(input.remotePath, (statErr, attrs) => {
          if (statErr) return reject(statErr);
          const mode = attrs.mode ?? 0;
          resolve({
            mode,
            size: attrs.size,
            type: attrs.isDirectory() ? "directory" : attrs.isFile() ? "file" : "other",
            modifyTime: (attrs.mtime ?? 0) * 1000,
            accessTime: (attrs.atime ?? 0) * 1000,
          });
        });
    }), input.signal);
  });
}

export type RemoteTargetType = { type: "file" | "directory" | "other"; size: number } | null;

/**
 * What each path points at, following symbolic links (stat, not lstat); null
 * where it does not resolve, as for a dangling link. One SFTP channel, one
 * path at a time: a channel per path ran into the server's session limit.
 */
export async function statRemoteTargetTypes(input: SshConnectionParams & { remotePaths: string[]; root?: { path: string; windows: boolean } }): Promise<RemoteTargetType[]> {
  if (input.remotePaths.length === 0) return [];
  if (usesAgentOnly(input)) {
    const source = "import json,os,stat,sys\nout=[]\nroot=sys.argv[1]\nfor p in sys.argv[2:]:\n try:\n  p=os.path.realpath(p)\n  if root and os.path.commonpath([root,p])!=root: out.append(None); continue\n  s=os.stat(p)\n except OSError:\n  out.append(None); continue\n m=s.st_mode; out.append({'type':'directory' if stat.S_ISDIR(m) else ('file' if stat.S_ISREG(m) else 'other'),'size':s.st_size})\nprint(json.dumps(out))";
    const result = await execAgentOnly(input, pythonCommand(source, [input.root?.path ?? "", ...input.remotePaths]));
    return JSON.parse(result.stdout) as RemoteTargetType[];
  }
  return withReusableSshClient(input, (client) =>
    withSftpChannel(client, async (sftp) => {
      // SFTP pipelines requests: a directory of hundreds of links used to cost
      // one round trip each, in series. Keep a bounded window in flight.
      const out: RemoteTargetType[] = new Array(input.remotePaths.length).fill(null);
      let next = 0;
      const worker = async () => {
        while (next < input.remotePaths.length) {
          const index = next++;
          let target = input.remotePaths[index]!;
          if (input.root) {
            const resolved = await sftpRequest<string>(done => sftp.realpath(target, done)).catch(() => null);
            if (!resolved || !isInsideRoot(resolved, input.root.path, input.root.windows)) continue;
            target = resolved;
          }
          out[index] = await new Promise<RemoteTargetType>((resolve, reject) => {
            sftp.stat(target, (error, attrs) => {
              if (error) {
                // Missing or unreadable target: an unusable link, not a failed listing.
                if ([2, 3].includes((error as { code?: number }).code ?? -1)) return resolve(null);
                return reject(error);
              }
              resolve({ type: attrs.isDirectory() ? "directory" : attrs.isFile() ? "file" : "other", size: attrs.size });
            });
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(16, input.remotePaths.length) }, worker));
      return out;
    }, input.signal),
  );
}

/**
 * The login account's home directory as the host reports it: the
 * restricted file manager used to guess `/home/<user>`, which left accounts
 * with a home under /var/lib, /srv or an LDAP mount without any file access.
 */
export async function resolveRemoteHomeDirectory(input: SshConnectionParams): Promise<string> {
  if (usesAgentOnly(input)) {
    const source = "import os,pwd,sys\nprint(os.path.realpath(pwd.getpwnam(sys.argv[1]).pw_dir))";
    const result = await execAgentOnly(input, pythonCommand(source, [input.username]));
    const resolved = result.stdout.trim();
    if (result.exitCode !== 0 || !/^(\/|[A-Za-z]:[\\/])/.test(resolved)) throw new Error("Unable to resolve remote home directory");
    return resolved;
  }
  return withReusableSshClient(input, (client) =>
    withSftpChannel(client, (sftp) => new Promise<string>((resolve, reject) => {
      sftp.realpath(".", (error, value) => {
        if (error) return reject(error);
        if (!value.startsWith("/")) return reject(new Error("Unable to resolve remote home directory"));
        resolve(value);
      });
    }), input.signal),
  );
}

/** A path component is a symbolic link whose target does not exist. */
export class RemoteDanglingLinkError extends Error {
  constructor(readonly remotePath: string) {
    super(`Dangling symbolic link: ${remotePath}`);
    this.name = "RemoteDanglingLinkError";
  }
}

/**
 * Resolve the canonical (symlink-free) absolute path of `remotePath` on the
 * remote host. For a path that does not yet exist (e.g. an upload/mkdir/rename
 * target), the deepest EXISTING ancestor is resolved via the remote realpath
 * and the remaining not-yet-existing segments are re-appended. This lets a
 * caller enforce a home-directory jail that a symlinked parent could otherwise
 * bypass, while still allowing creation of brand-new paths.
 */
export async function resolveRemoteRealPath(
  input: SshConnectionParams & { remotePath: string },
): Promise<string> {
  const posix = await import("node:path/posix");
  const target = input.remotePath;

  if (usesAgentOnly(input)) {
    // os.path.realpath resolves existing components and leaves the rest intact.
    const source = "import os,sys\nprint(os.path.realpath(sys.argv[1]))";
    const result = await execAgentOnly(input, pythonCommand(source, [target]), 60_000, input.signal);
    const resolved = result.stdout.trim();
    // No answer is not an answer: returning the unresolved input here would
    // let every containment check pass without having looked at the host.
    // An absolute POSIX path, or a drive path should a Windows host answer.
    if (result.exitCode !== 0 || !/^(\/|[A-Za-z]:[\\/])/.test(resolved)) throw new Error("Unable to resolve remote path");
    return resolved;
  }

  return withReusableSshClient(input, (client) =>
    withSftpChannel(client, async (sftp) => {
      const segments = target.split("/").filter(Boolean);
      const trailing: string[] = [];
      for (let i = segments.length; i >= 0; i -= 1) {
        const candidate = "/" + segments.slice(0, i).join("/");
        try {
          const resolved = await new Promise<string>((resolve, reject) => {
            sftp.realpath(candidate, (error, value) => error ? reject(error) : resolve(value));
          });
          return trailing.length > 0 ? posix.join(resolved, ...trailing.reverse()) : resolved;
        } catch (error) {
          // Only a missing path permits walking up. Permission/transport errors
          // cannot establish containment and must reach the access-control caller.
          if ((error as { code?: number }).code !== 2) throw error;
          const isSymlink = await new Promise<boolean>((resolve, reject) => {
            sftp.lstat(candidate, (statError, stats) => {
              if (!statError) return resolve(stats.isSymbolicLink());
              if ((statError as { code?: number }).code === 2) return resolve(false);
              reject(statError);
            });
          });
          // A dangling link is not a missing filename: writing through it can
          // create its target elsewhere, outside the permitted root.
          if (isSymlink) throw new RemoteDanglingLinkError(candidate);
        }
        if (i > 0) trailing.push(segments[i - 1]!);
      }
      throw new Error("Unable to resolve remote path");
    }, input.signal),
  );
}
