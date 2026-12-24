import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { usesAgentOnly, type SshConnectionParams } from "./client-connection";
import { execAgentOnly, pythonCommand, withSftpChannel } from "./client-file-transport";
import { withReusableSshClient } from "./client-session";
import { atomicSftpWrite, uploadStageName } from "./sftp-operations";
import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "./sftp-timeout";

// Six million binary bytes fit in the Agent's 8 MiB stdout budget after base64 encoding.
export const AGENT_FILE_MAX_BYTES = 6_000_000;

export async function readRemoteFile(
  input: SshConnectionParams & { remotePath: string; maxBytes?: number },
): Promise<Buffer> {
  if (usesAgentOnly(input)) {
    const sizeResult = await execAgentOnly(
      input,
      pythonCommand("import os,sys\nprint(os.path.getsize(sys.argv[1]))", [input.remotePath]),
    );
    const sizeText = sizeResult.stdout.trim();
    const size = Number(sizeText);
    if (!/^\d+$/.test(sizeText) || !Number.isSafeInteger(size)) {
      throw new BusinessError(t("backend.server.agentFileSizeUnknown"));
    }
    if (size > AGENT_FILE_MAX_BYTES) throw new BusinessError(t("backend.server.agentReadLimit"));
    if (input.maxBytes !== undefined && size > input.maxBytes) throw new BusinessError(t("backend.storage.remoteReadTooLarge"));
    // Bound the second read even when the file grows after the stat. One extra
    // byte distinguishes a complete file from a prefix of a larger file.
    const source = "import base64,sys\nwith open(sys.argv[1],'rb') as f: data=f.read(int(sys.argv[2]))\nprint(base64.b64encode(data).decode())";
    const result = await execAgentOnly(input, pythonCommand(source, [input.remotePath, String(size + 1)]));
    const encoded = result.stdout.trim();
    const content = Buffer.from(encoded, "base64");
    if (content.length !== size || encoded.length !== 4 * Math.ceil(size / 3)) {
      throw new BusinessError(t("backend.server.agentFileSizeChanged"));
    }
    return content;
  }
  return withReusableSshClient(input, async (client) => {
    return withSftpChannel(client, (sftp, progress) => new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let received = 0;
        const readStream = sftp.createReadStream(input.remotePath);
        readStream.on("data", (chunk: Buffer | string) => {
          progress();
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          received += buf.length;
          // Enforce the cap while streaming so an unindexed multi-GB file can
          // never be buffered whole into memory (OOM). Destroy the stream and
          // reject as soon as we cross the limit instead of reading to EOF.
          if (input.maxBytes !== undefined && received > input.maxBytes) {
            try { readStream.destroy(); } catch { /* best-effort */ }
            reject(new BusinessError(t("backend.storage.remoteReadTooLarge")));
            return;
          }
          chunks.push(buf);
        });
        readStream.on("end", () => {
          resolve(Buffer.concat(chunks));
        });
        readStream.on("error", reject);
    }), input.signal, SFTP_TRANSFER_IDLE_TIMEOUT_MS);
  });
}

/**
 * Base64 characters per Agent write command (a multiple of 4, so each chunk
 * decodes alone). The Agent runs a job as `sh -c <command>`: one argument,
 * which Linux caps at 128 KiB (MAX_ARG_STRLEN). A file sent in one command
 * failed to start beyond about 96 KB — and the Agent never reported that job,
 * so the write hung until its timeout.
 */
const AGENT_WRITE_CHUNK = 64 * 1024;

export async function writeRemoteFile(input: SshConnectionParams & { remotePath: string; content: string | Buffer; root?: { path: string; windows: boolean } }): Promise<void> {
  if (usesAgentOnly(input)) {
    if (Buffer.byteLength(input.content) > AGENT_FILE_MAX_BYTES) throw new BusinessError(t("backend.server.agentWriteLimit"));
    const encoded = Buffer.from(input.content).toString("base64");
    // The content travels in the text of the jobs that write it, which their rows do not keep.
    const withContent = { ...input, redactCommandWhenDone: true };
    // Agent jobs run in separate processes. Re-open the parent without following
    // links on every chunk, and match both inode identities before writing.
    const openParent = `import base64,json,os,stat,sys
def parent_dir(dst):
 fd=os.open('/',os.O_DIRECTORY)
 for part in os.path.dirname(dst).strip('/').split('/'):
  if not part: continue
  child=os.open(part,os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
  os.close(fd)
  fd=child
 return fd
def identity(fd):
 st=os.fstat(fd)
 return [str(st.st_dev),str(st.st_ino)]
`;
    const created = await execAgentOnly(withContent, pythonCommand(openParent + `
dst=os.path.realpath(sys.argv[1])
root=sys.argv[3]
if root and (dst!=os.path.normpath(sys.argv[1]) or os.path.commonpath([dst,root])!=root): raise PermissionError("Outside the authorized directory")
parent=parent_dir(dst)
name=sys.argv[4]
os.mkdir(name,0o700,dir_fd=parent)
stage=os.open(name,os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
if os.fstat(stage).st_uid!=os.geteuid() or os.fstat(stage).st_mode & 0o077: raise PermissionError("Stage changed")
try:
 fd=os.open('content',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=stage)
 with os.fdopen(fd,'wb') as f:
  binding=[dst,name,identity(parent),identity(stage),identity(fd)]
  f.write(base64.b64decode(sys.argv[2]))
except:
 if 'fd' in locals(): os.unlink('content',dir_fd=stage)
 os.rmdir(name,dir_fd=parent)
 raise
print(json.dumps(binding))`, [input.remotePath, encoded.slice(0, AGENT_WRITE_CHUNK), input.root?.path ?? "", uploadStageName()]));
    const binding = created.stdout.trim();
    const reopen = openParent + `
dst,name,parentId,stageId,fileId=json.loads(sys.argv[1])
parent=parent_dir(dst)
if identity(parent)!=parentId: raise PermissionError("Parent changed")
stage=os.open(name,os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
if identity(stage)!=stageId: raise PermissionError("Stage changed")
fd=os.open('content',os.O_NOFOLLOW|os.O_WRONLY|os.O_APPEND|os.O_NONBLOCK,dir_fd=stage)
if identity(fd)!=fileId or os.fstat(fd).st_nlink!=1: raise PermissionError("Stage changed")
`;
    try {
      for (let offset = AGENT_WRITE_CHUNK; offset < encoded.length; offset += AGENT_WRITE_CHUNK) {
        await execAgentOnly(withContent, pythonCommand(reopen + "with os.fdopen(fd,'ab') as f: f.write(base64.b64decode(sys.argv[2]))", [binding, encoded.slice(offset, offset + AGENT_WRITE_CHUNK)]));
      }
      await execAgentOnly(input, pythonCommand(reopen + `
target=os.path.basename(dst)
try: st=os.stat(target,dir_fd=parent,follow_symlinks=False)
except FileNotFoundError: st=None
if st:
 if not stat.S_ISREG(st.st_mode): raise ValueError("Expected regular file")
 fileStat=os.fstat(fd)
 if (fileStat.st_uid,fileStat.st_gid)!=(st.st_uid,st.st_gid): os.fchown(fd,st.st_uid,st.st_gid)
 os.fchmod(fd,st.st_mode & 0o777)
else:
 mask=os.umask(0o077)
 os.fchmod(fd,0o666 & ~mask)
os.replace('content',target,src_dir_fd=stage,dst_dir_fd=parent)
try: os.rmdir(name,dir_fd=parent)
except OSError: pass`, [binding]));
    } catch (error) {
      await execAgentOnly(input, pythonCommand(reopen + "os.unlink('content',dir_fd=stage)\nos.rmdir(name,dir_fd=parent)", [binding])).catch(() => undefined);
      throw error;
    }
    return;
  }
  await withReusableSshClient(input, async (client) => {
    await withSftpChannel(client, (sftp, progress) => atomicSftpWrite(sftp, input.remotePath, stream => new Promise<void>((resolve, reject) => {
      const content = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content);
      let offset = 0;
      stream.once("close", resolve);
      stream.once("error", reject);
      const next = (error?: Error | null) => {
        if (error) { reject(error); return; }
        if (stream.destroyed) return;
        progress();
        if (offset === content.length) { stream.end(); return; }
        const chunk = content.subarray(offset, offset + 64 * 1024);
        offset += chunk.length;
        stream.write(chunk, next);
      };
      next();
    }), input.root, 0o666, input.signal), input.signal, SFTP_TRANSFER_IDLE_TIMEOUT_MS);
  });
}
