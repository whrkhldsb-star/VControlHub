import { deflateSync } from "node:zlib";

import { serviceCommand, type OsDialect } from "@/lib/ssh/os-dialect";
import { shellQuote } from "@/lib/shell-quote";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import {
  isSensitiveRemotePath,
  PSEUDO_FILESYSTEM_ROOTS,
  SENSITIVE_FILE_GLOBS,
  SENSITIVE_FILE_NAMES,
  SENSITIVE_PATH_SEGMENTS,
  SENSITIVE_SYSTEM_PATHS,
} from "@/lib/command/sensitive-paths";
import {
  classifyConfigWritePath,
  CONFIG_CHANGE_ID_REGEX,
  normalizeExpectedBefore,
  SHA256_HEX_REGEX,
} from "./config-write-policy";
import { MAX_CONFIG_PATCH_EDITS, MAX_READ_FILE_LINES, type HostedActionType } from "./hosted-tools";

export { isSensitiveRemotePath };

// ── 根据操作类型构建 shell 命令 ─────────────────────────────

function normalizeTail(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value ?? 50);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) return null;
  return parsed;
}

function normalizeLogPath(value: unknown): string | null {
  const path = typeof value === "string" && value.trim() ? value.trim() : "/var/log/syslog";
  if (!path.startsWith("/")) return null;
  if (path.includes("\0") || path.includes("\n") || path.includes("\r")) return null;
  if (path.split("/").some((segment) => segment === "..")) return null;
  if (!/^[/A-Za-z0-9._+@:-]+$/.test(path)) return null;
  return path;
}

function normalizeFilter(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") return null;
  const filter = value.trim();
  if (filter.length > 120 || filter.includes("\0") || filter.includes("\n") || filter.includes("\r")) return null;
  return filter;
}

function normalizeIdentifier(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const identifier = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}$/.test(identifier)) return null;
  return identifier;
}

/** Docker image refs may include registry/path and tags (e.g. ghcr.io/org/app:1.0). */
function normalizeDockerImage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const image = value.trim();
  if (!image || image.length > 256) return null;
  if (image.includes("\0") || image.includes("\n") || image.includes("\r") || image.includes(" ")) return null;
  // allow slash for namespaced paths; still ban shell metacharacters
  if (!/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,255}$/.test(image)) return null;
  if (image.includes("..")) return null;
  return image;
}

/**
 * Canonical absolute path (A7-01): `//etc/shadow`, `/./etc/shadow` and
 * `/etc//shadow` all become `/etc/shadow` so the sensitive-path rules below
 * see the same string the kernel resolves. `..` stays refused outright.
 */
function normalizeAbsolutePath(value: unknown): string | null {
  const path = typeof value === "string" ? value.trim() : "";
  if (!path.startsWith("/") || /[\0\n\r]/.test(path)) return null;
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === "..")) return null;
  if (!/^[/A-Za-z0-9._+@:\- ]+$/.test(path)) return null;
  return `/${segments.join("/")}`;
}

function normalizeReadablePath(value: unknown): string | null {
  const path = normalizeAbsolutePath(value);
  return path && !isSensitiveRemotePath(path) ? path : null;
}

/**
 * Directory base names a recursive search never descends into (and never starts in). Besides the
 * per-user credential stores this covers the system secret stores behind SENSITIVE_SYSTEM_PATHS
 * (D6-01): `/run/secrets`, `/etc/wireguard`, `/etc/kubernetes`, `/etc/rancher/k3s`, kubelet/rancher state.
 */
const SEARCH_EXCLUDED_DIRS = [
  ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".azure", "gcloud", "sudoers.d", "proc", "sys", "dev",
  "secrets", "wireguard", "kubernetes", "k3s", "rancher", "kubelet",
];
/** File names a recursive search skips because they hold cluster credentials or container env secrets. */
const SEARCH_EXCLUDED_FILES = ["admin.conf", "k3s.yaml", "config.v2.json", "kubeconfig", "*.kubeconfig"];
/**
 * Trees a recursive search may not start in at all (D6-01): runtime secret mounts, container
 * state (plaintext container env), and cluster/VPN configuration. Listing them stays allowed.
 */
const SEARCH_PROTECTED_ROOTS = /^\/(?:run|var\/run|var\/lib\/(?:docker|containerd|kubelet|rancher)|etc\/(?:kubernetes|rancher|wireguard))(?:\/|$)/;

// Use the same policy in the target's filesystem namespace. Check both the resolved path
// and the opened descriptor, then give that descriptor to tail or use it as grep's cwd.
// A renamed directory or replaced symlink cannot redirect a later open of the input path.
// Kinds: "file" (tail), "directory" (listing), "tree" (recursive search; also refuses protected roots).
const OPEN_READABLE_TARGET = `import os, re, stat, sys
def check(path):
    if (not path.startswith("/") or path.endswith(" (deleted)") or "\\n" in path or "\\r" in path or
        re.match(r"${PSEUDO_FILESYSTEM_ROOTS.source}", path) or
        re.match(r"${SENSITIVE_SYSTEM_PATHS.source}", path) or
        re.fullmatch(r"${SENSITIVE_FILE_NAMES.source}", os.path.basename(path), re.IGNORECASE) or
        (sys.argv[2] != "file" and any(part in ${JSON.stringify(SEARCH_EXCLUDED_DIRS)} for part in path.split("/"))) or
        (sys.argv[2] == "tree" and re.match(r"${SEARCH_PROTECTED_ROOTS.source}", path)) or
        any("/" + part + "/" in path + "/" for part in ${JSON.stringify([...SENSITIVE_PATH_SEGMENTS])})):
        sys.exit("Protected path")

path = os.path.realpath(sys.argv[1])
check(path)
fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY | os.O_NOFOLLOW)
check(os.readlink("/proc/self/fd/" + str(fd)))
opened = os.fstat(fd)
mode = opened.st_mode
if sys.argv[2] in ("directory", "tree") and stat.S_ISDIR(mode):
    os.fchdir(fd)
elif sys.argv[2] == "file" and stat.S_ISREG(mode) and opened.st_nlink == 1:
    os.dup2(fd, 0)
else:
    sys.exit("Unexpected file type")
os.execvp(sys.argv[3], sys.argv[3:])`;

function openReadableTarget(path: string, kind: "file" | "directory" | "tree") {
  return `python3 -I -c ${shellQuote(OPEN_READABLE_TARGET)} ${shellQuote(path)} ${kind}`;
}

/** Same refusal as the "tree" check above, applied before a command is built at all. */
function isProtectedSearchRoot(path: string): boolean {
  return SEARCH_PROTECTED_ROOTS.test(path) || path.split("/").some((segment) => SEARCH_EXCLUDED_DIRS.includes(segment));
}

/** File-name globs a recursive search never reads (matched case-insensitively). */
const SEARCH_EXCLUDED_FILE_GLOBS = [
  "shadow", "gshadow", "shadow-", "gshadow-", "sudoers", "master.passwd", "ssh_host_*_key", "*_history",
  ...SEARCH_EXCLUDED_FILES, ...SENSITIVE_FILE_GLOBS,
].map((glob) => glob.toLowerCase());

/**
 * The recursive literal search (P1-9). It runs in the directory OPEN_READABLE_TARGET checked and opened, and
 * applies the shared path policy at every level, by full path, not just by base name:
 * - every directory is pruned before descent when it is protected: a pseudo filesystem, a SENSITIVE_SYSTEM_PATHS
 *   tree (the Agent installation, the platform's config-backup tree, sudoers.d, runtime secrets, ...), a
 *   protected search root, an excluded directory name or a credential-store segment; symlinked directories are
 *   never followed;
 * - every matched file is checked by name and full path before it is opened, opened O_NOFOLLOW, and its opened
 *   descriptor's real path is checked again before a byte is read (a swapped symlink or renamed directory
 *   cannot redirect the read into a protected tree);
 * - binary files (NUL in the first 32 KiB) are skipped, output is `path:line:text` (grep -rFn), at most 200 lines.
 */
const SEARCH_TREE_PROGRAM = compactPython(`import fnmatch,os,re,stat,sys
Q=os.fsencode(sys.argv[1])
P=sys.argv[2]
D=sys.argv[3]
XD=set(${JSON.stringify(SEARCH_EXCLUDED_DIRS)})
XF=${JSON.stringify(SEARCH_EXCLUDED_FILE_GLOBS)}
SG=${JSON.stringify([...SENSITIVE_PATH_SEGMENTS])}
def bad(p,isdir):
    if (re.match(r"${PSEUDO_FILESYSTEM_ROOTS.source}",p) or re.match(r"${SENSITIVE_SYSTEM_PATHS.source}",p) or
        re.match(r"${SEARCH_PROTECTED_ROOTS.source}",p) or any(x in XD for x in p.split("/")) or
        any("/"+s+"/" in p+"/" for s in SG)):
        return True
    n=os.path.basename(p)
    return not isdir and (re.fullmatch(r"${SENSITIVE_FILE_NAMES.source}",n,re.IGNORECASE) is not None or
        any(fnmatch.fnmatchcase(n.lower(),g) for g in XF))
R=os.getcwd()
left=200
def scan(rel):
    global left
    try:
        fd=os.open(rel,os.O_RDONLY|os.O_NONBLOCK|os.O_NOCTTY|os.O_NOFOLLOW)
    except OSError:
        return
    try:
        s=os.fstat(fd)
        if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or bad(os.readlink("/proc/self/fd/"+str(fd)),False):
            return
        with os.fdopen(os.dup(fd),"rb") as f:
            if b"\\0" in f.read(32768):
                return
            f.seek(0)
            for i,line in enumerate(f,1):
                if Q in line and b"\\0" not in line:
                    sys.stdout.buffer.write(os.fsencode(D+"/"+rel[2:])+b":"+str(i).encode()+b":"+line.rstrip(b"\\n")+b"\\n")
                    left-=1
                    if left<=0:
                        sys.stdout.flush()
                        os._exit(0)
    except OSError:
        return
    finally:
        os.close(fd)
for top,dirs,files in os.walk("."):
    base=os.path.normpath(os.path.join(R,top))
    dirs[:]=sorted(x for x in dirs if not bad(os.path.join(base,x),True))
    for name in sorted(files):
        if fnmatch.fnmatchcase(name,P) and not bad(os.path.join(base,name),False):
            scan(os.path.join(top,name))
sys.stdout.flush()`);

function normalizeLiteralQuery(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const query = value.trim();
  return !query || query.length > 200 || /[\0\n\r]/.test(query) ? null : query;
}

function normalizeFilePattern(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "*";
  if (typeof value !== "string") return null;
  const pattern = value.trim();
  return /^[A-Za-z0-9*?._-]{1,80}$/.test(pattern) ? pattern : null;
}

function normalizeShellLiteral(value: unknown, maxLength = 10_000): string | null {
  if (typeof value !== "string") return null;
  if (value.includes("\0") || value.length > maxLength) return null;
  return value;
}

/**
 * Placeholders the platform writes where it withheld something from the model: the secret masker's
 * (`[REDACTED]`, `[REDACTED_TOKEN]`, `[REDACTED PRIVATE KEY]`), the tool-call sanitizer's
 * (`[REDACTED_CONFIG_CONTENT]`) and the common spellings of other tools (`***REDACTED***`, `<redacted>`).
 */
const REDACTION_PLACEHOLDER = /\[REDACTED(?:[ _][A-Z_ ]{1,40})?\]|\*{3}\s*REDACTED\s*\*{3}|<redacted>/i;

/**
 * True when a text a model wants written still carries a redaction placeholder. File reads mask secrets, so a
 * model that echoes what it read back into `modify_config` would replace the real secret with the literal
 * placeholder (and the masked review diff would show no change at all). Such content is never written.
 */
export function containsRedactionPlaceholder(value: unknown): boolean {
  return typeof value === "string" && REDACTION_PLACEHOLDER.test(value);
}

/**
 * The exact bytes `modify_config` writes for a proposed content: a non-empty text gets a final newline when it
 * has none (as the heredoc it replaces always wrote one), so the reviewed diff and the written file agree.
 */
export function normalizeConfigContentForWrite(value: unknown): string | null {
  const content = normalizeShellLiteral(value);
  if (content === null) return null;
  if (containsRedactionPlaceholder(content)) return null;
  return content === "" || content.endsWith("\n") ? content : `${content}\n`;
}

export type ConfigPatchEdit = { oldText: string; newText: string };
export type ConfigPatchRefusal = "shape" | "count" | "empty_old" | "noop" | "placeholder" | "too_long";

/** Longest combined text of a patch (the command that carries it is bounded like any other). */
export const MAX_CONFIG_PATCH_CHARS = 8_000;

/**
 * The ordered replacements of a `patch_config` call, or why they are refused. Applied on the server against the
 * real file, so neither side of an edit may be a redaction placeholder: the old text could never match and the
 * new text would be written literally.
 */
export function normalizeConfigPatchEdits(value: unknown): { edits: ConfigPatchEdit[] } | { refusal: ConfigPatchRefusal } {
  if (!Array.isArray(value)) return { refusal: "shape" };
  if (value.length === 0 || value.length > MAX_CONFIG_PATCH_EDITS) return { refusal: "count" };
  const edits: ConfigPatchEdit[] = [];
  let total = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { refusal: "shape" };
    const { oldText, newText, ...rest } = entry as Record<string, unknown>;
    if (typeof oldText !== "string" || typeof newText !== "string" || Object.keys(rest).length > 0) return { refusal: "shape" };
    if (oldText.includes("\0") || newText.includes("\0")) return { refusal: "shape" };
    if (oldText === "") return { refusal: "empty_old" };
    if (oldText === newText) return { refusal: "noop" };
    if (containsRedactionPlaceholder(oldText) || containsRedactionPlaceholder(newText)) return { refusal: "placeholder" };
    total += oldText.length + newText.length;
    if (total > MAX_CONFIG_PATCH_CHARS) return { refusal: "too_long" };
    edits.push({ oldText, newText });
  }
  return { edits };
}

/** A patch as the remote programs take it: compressed JSON pairs, never interpreted by a shell. */
function encodeConfigPatch(edits: readonly ConfigPatchEdit[]): string {
  return deflateSync(Buffer.from(JSON.stringify(edits.map((edit) => [edit.oldText, edit.newText])), "utf8"), { level: 9 }).toString("base64");
}

/** First token of the one-line JSON trailer the config write / restore script prints last. */
export const CONFIG_RESULT_MARKER = "VCH_CONFIG_RESULT";
/** First token of the one-line JSON answer of the read-only preview probe. */
export const CONFIG_PROBE_MARKER = "VCH_CONFIG_PROBE";
/** First token of the first line `read_file` prints: what part of the file follows. */
export const READ_FILE_META_MARKER = "VCH_READ_META";
/** Bytes of file content one `read_file` call returns at most (whole lines; a longer first line is cut). */
export const READ_FILE_BYTE_BUDGET = 12_000;

/** One space per indentation level: the same program, in fewer characters of the 10,000 a command may take. */
function compactPython(source: string): string {
  return source.replace(/^(?: {4})+/gm, (indent) => " ".repeat(indent.length / 4));
}

/**
 * Atomic config write / restore, run with `python3 -I` as the server's login user.
 *
 * - No absolute path appears literally in the program: the backup root is joined from its segments at run
 *   time, so the command classifier never mistakes the program for a write to a protected path and the root
 *   itself (refused for `modify_config` by config-write-policy) is never named by anything the model wrote.
 * - Backup root and per-change directory: created 0700, owned by the effective user (checked with fstat).
 *   `orig` and `meta.json`: created O_EXCL|O_NOFOLLOW, 0600, and every backup file opened later must be a
 *   regular file, `st_nlink == 1` and owned by `geteuid()`.
 * - Write: compare against the reviewed `beforeSha256` (or "absent", or "*" when no preview was taken),
 *   back the original up and verify the backup's digest, then a temp file in the target directory, fsync,
 *   recheck identity and digest immediately before replace, then fsync the directory. An unrelated writer that
 *   ignores the path lock can still race the final syscall. Restore: compare against the change's `afterSha256`
 *   (unless forced), verify `meta.sha256` of the backup, then the same atomic replace (or removal of a file the
 *   change created).
 * - The target directory is opened O_DIRECTORY|O_NOFOLLOW and must resolve to itself; every later operation
 *   is relative to that descriptor, so a swapped symlink cannot redirect the write.
 * - Prints exactly one `VCH_CONFIG_RESULT {json}` line (digests, never content); exit 3 on a refusal.
 */
const CONFIG_PROGRAM_PRELUDE = `import base64,fcntl,hashlib,json,os,stat,sys,time,zlib
A=sys.argv
OP=A[1] if len(A)>1 else ""
EU=os.geteuid()
NF=os.O_NOFOLLOW|os.O_NOCTTY|os.O_CLOEXEC
LIM=524288
ROOT=os.path.join(os.sep,"var","backups","vcontrolhub-config")
def out(**k):
    sys.stdout.write("${CONFIG_RESULT_MARKER} "+json.dumps(k,sort_keys=True)+"\\n")
    sys.stdout.flush()
def fail(e,**k):
    out(ok=False,op=OP,error=e,**k)
    sys.exit(3)
def sha(b):
    return hashlib.sha256(b).hexdigest()
def fdpath(fd,p):
    try:
        return os.readlink(os.path.join(os.sep,"proc","self","fd",str(fd)))
    except OSError:
        return os.path.realpath(p)
def odir(p):
    try:
        fd=os.open(p,os.O_RDONLY|os.O_DIRECTORY|NF)
    except OSError:
        fail("directory_unavailable")
    if fdpath(fd,p)!=p:
        os.close(fd)
        fail("symlinked_path")
    return fd
def owned(fd,kind):
    s=os.fstat(fd)
    good=stat.S_ISDIR(s.st_mode) if kind=="d" else (stat.S_ISREG(s.st_mode) and s.st_nlink==1)
    if not good or s.st_uid!=EU:
        fail("backup_untrusted")
    return s
def slurp(fd,s):
    if s.st_size>LIM:
        fail("file_too_large")
    b=bytearray()
    while True:
        c=os.read(fd,65536)
        if not c:
            break
        b+=c
        if len(b)>LIM:
            fail("file_too_large")
    return bytes(b)
def read_target(dfd,name):
    try:
        fd=os.open(name,os.O_RDONLY|os.O_NONBLOCK|NF,dir_fd=dfd)
    except FileNotFoundError:
        return None,None
    except OSError:
        fail("not_regular_file")
    try:
        s=os.fstat(fd)
        if not stat.S_ISREG(s.st_mode):
            fail("not_regular_file")
        if s.st_nlink!=1:
            fail("hardlinked_file")
        if s.st_uid!=EU:
            if EU!=0:
                fail("untrusted_target")
            ds=os.fstat(dfd)
            if ds.st_uid not in (0,s.st_uid) or (ds.st_mode&0o002)!=0:
                fail("untrusted_target")
        return slurp(fd,s),s
    finally:
        os.close(fd)
def read_backup(dfd,name):
    try:
        fd=os.open(name,os.O_RDONLY|os.O_NONBLOCK|NF,dir_fd=dfd)
    except OSError:
        fail("backup_missing")
    try:
        return slurp(fd,owned(fd,"f"))
    finally:
        os.close(fd)
def wall(fd,data):
    v=memoryview(data)
    while v:
        v=v[os.write(fd,v):]
def put_backup(dfd,name,data):
    fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|NF,0o600,dir_fd=dfd)
    try:
        owned(fd,"f")
        os.fchmod(fd,0o600)
        wall(fd,data)
        os.fsync(fd)
    finally:
        os.close(fd)
def verify(dfd,name,st,digest):
    b,s=read_target(dfd,name)
    actual=None if b is None else sha(b)
    try:
        last=os.stat(name,dir_fd=dfd,follow_symlinks=False)
    except FileNotFoundError:
        last=None
    def ident(v):
        return (v.st_dev,v.st_ino,v.st_ctime_ns,v.st_nlink) if v else None
    if actual!=digest or ident(st)!=ident(s) or ident(s)!=ident(last):
        fail("before_changed" if OP=="write" else "after_changed",path=A[2],**({"actualBeforeSha256":actual} if OP=="write" else {"currentSha256":actual}))
def swap(dfd,name,data,mode,uid,gid,tag,st,digest):
    tmp=".vch-"+tag+".tmp"
    fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|NF,0o600,dir_fd=dfd)
    try:
        try:
            wall(fd,data)
            os.fchmod(fd,mode)
            if uid is not None and gid is not None:
                try:
                    os.fchown(fd,uid,gid)
                except PermissionError:
                    pass
            os.fsync(fd)
        finally:
            os.close(fd)
        verify(dfd,name,st,digest)
        if st is None:
            try:
                os.link(tmp,name,src_dir_fd=dfd,dst_dir_fd=dfd,follow_symlinks=False)
            except FileExistsError:
                fail("before_changed" if OP=="write" else "after_changed",path=A[2])
            os.unlink(tmp,dir_fd=dfd)
        else:
            os.replace(tmp,name,src_dir_fd=dfd,dst_dir_fd=dfd)
    except BaseException:
        try:
            os.unlink(tmp,dir_fd=dfd)
        except OSError:
            pass
        raise
    os.fsync(dfd)
def broot(create):
    if create:
        try:
            os.makedirs(os.path.dirname(ROOT),0o755,exist_ok=True)
            os.mkdir(ROOT,0o700)
        except FileExistsError:
            pass
        except OSError:
            fail("backup_unavailable")
    try:
        fd=os.open(ROOT,os.O_RDONLY|os.O_DIRECTORY|NF)
    except OSError:
        fail("backup_unavailable")
    if fdpath(fd,ROOT)!=ROOT:
        fail("backup_untrusted")
    owned(fd,"d")
    os.fchmod(fd,0o700)
    return fd
def lock_path(rfd,path):
    try:
        os.mkdir(".locks",0o700,dir_fd=rfd)
    except FileExistsError:
        pass
    except OSError:
        fail("backup_unavailable")
    try:
        ld=os.open(".locks",os.O_RDONLY|os.O_DIRECTORY|NF,dir_fd=rfd)
    except OSError:
        fail("backup_unavailable")
    try:
        owned(ld,"d")
        os.fchmod(ld,0o700)
        ln=sha(path.encode())+".lock"
        lfd=os.open(ln,os.O_RDWR|os.O_CREAT|NF,0o600,dir_fd=ld)
        try:
            owned(lfd,"f")
            os.fchmod(lfd,0o600)
            fcntl.flock(lfd,fcntl.LOCK_EX)
            return lfd
        except BaseException:
            os.close(lfd)
            raise
    finally:
        os.close(ld)
def cdir(rfd,cid,create):
    if create:
        try:
            os.mkdir(cid,0o700,dir_fd=rfd)
        except FileExistsError:
            fail("backup_exists")
    try:
        fd=os.open(cid,os.O_RDONLY|os.O_DIRECTORY|NF,dir_fd=rfd)
    except OSError:
        fail("backup_missing")
    owned(fd,"d")
    os.fchmod(fd,0o700)
    return fd
def main():
    path=A[2]
    d,name=os.path.split(path)
    if not path.startswith(os.sep) or not name or os.path.normpath(path)!=path:
        fail("invalid_path")
    dfd=odir(d)
`;

/** Where the patch step goes in the write program (only the program of a patch carries it). */
const CONFIG_PATCH_SLOT = "#PATCH#\n";

/**
 * `patch_config`: the payload is a list of [old, new] pairs, applied in order to the file as it is now. Each old
 * text must occur exactly once; the result must have the digest that was reviewed (A[7], or "*" when the file was
 * never read for a preview). Nothing is written when any step fails.
 */
const CONFIG_PATCH_STEP = `        if before is None:
            fail("patch_target_missing",path=path)
        try:
            cur=before.decode("utf-8")
        except UnicodeDecodeError:
            fail("patch_binary",path=path)
        for o,n in json.loads(data.decode("utf-8")):
            if cur.count(o)!=1:
                fail("patch_ambiguous" if o in cur else "patch_no_match",path=path)
            cur=cur.replace(o,n)
        data=cur.encode("utf-8")
        if len(data)>LIM:
            fail("file_too_large",path=path)
        if A[7]!="*" and sha(data)!=A[7]:
            fail("patch_result_changed",path=path)
`;

const CONFIG_WRITE_MAIN = `    data=zlib.decompress(base64.b64decode(A[3],validate=True))
    exp,cid,prot=A[4],A[5],A[6]=="1"
    rfd=broot(True)
    lfd=lock_path(rfd,path)
    try:
        before,st=read_target(dfd,name)
        bsha=None if before is None else sha(before)
        if (exp=="absent" and before is not None) or (exp not in ("*","absent") and bsha!=exp):
            fail("before_changed",path=path,actualBeforeSha256=bsha)
${CONFIG_PATCH_SLOT}        asha=sha(data)
        orig_mode=stat.S_IMODE(st.st_mode) if st else (0o600 if prot else 0o644)
        mode=0o600 if prot else orig_mode
        uid=st.st_uid if st else None
        gid=st.st_gid if st else None
        cfd=cdir(rfd,cid,True)
        if before is not None:
            put_backup(cfd,"orig",before)
            if sha(read_backup(cfd,"orig"))!=bsha:
                fail("backup_corrupt")
        meta={"v":1,"path":path,"existed":before is not None,"sha256":bsha,"afterSha256":asha,"mode":orig_mode,"uid":uid,"gid":gid,"protected":prot,"createdAt":int(time.time())}
        put_backup(cfd,"meta.json",json.dumps(meta,sort_keys=True).encode())
        os.fsync(cfd)
        os.fsync(rfd)
        swap(dfd,name,data,mode,uid,gid,cid,st,bsha)
        out(ok=True,op=OP,status="applied",path=path,protected=prot,existed=before is not None,beforeSha256=bsha,afterSha256=asha,backupId=cid)
    finally:
        os.close(lfd)
`;

const CONFIG_RESTORE_MAIN = `    cid,exp=A[3],A[4]
    prot=len(A)<6 or A[5]!="0"
    rfd=broot(False)
    lfd=lock_path(rfd,path)
    try:
        cfd=cdir(rfd,cid,False)
        try:
            meta=json.loads(read_backup(cfd,"meta.json").decode())
        except ValueError:
            fail("backup_mismatch")
        mode=meta.get("mode")
        if meta.get("v")!=1 or meta.get("path")!=path or not isinstance(mode,int):
            fail("backup_mismatch")
        cur,st=read_target(dfd,name)
        csha=None if cur is None else sha(cur)
        if exp!="*" and (csha!=exp or exp!=meta.get("afterSha256")):
            fail("after_changed",path=path,currentSha256=csha)
        if meta.get("existed"):
            orig=read_backup(cfd,"orig")
            if sha(orig)!=meta.get("sha256"):
                fail("backup_corrupt")
            swap(dfd,name,orig,0o600 if prot or meta.get("protected") is True else mode&0o7777,meta.get("uid"),meta.get("gid"),cid+"-r-"+str(os.getpid())+"-"+str(time.time_ns()),st,csha)
            rsha=meta.get("sha256")
        else:
            verify(dfd,name,st,csha)
            if cur is not None:
                os.unlink(name,dir_fd=dfd)
                os.fsync(dfd)
            rsha=None
        out(ok=True,op=OP,status="restored",path=path,backupId=cid,restoredSha256=rsha,previousSha256=csha)
    finally:
        os.close(lfd)
`;

const CONFIG_PROGRAM_EPILOGUE = `try:
    main()
except SystemExit:
    raise
except Exception as e:
    fail("unexpected",detail=type(e).__name__)`;

/** Only the branch an operation needs is sent: the write program leaves room for the content. */
function configProgram(op: "write" | "patch" | "restore"): string {
  const main = op === "restore" ? CONFIG_RESTORE_MAIN : CONFIG_WRITE_MAIN.replace(CONFIG_PATCH_SLOT, op === "patch" ? CONFIG_PATCH_STEP : "");
  return compactPython(`${CONFIG_PROGRAM_PRELUDE}${main}${CONFIG_PROGRAM_EPILOGUE}`);
}
const CONFIG_WRITE_PROGRAM = configProgram("write");
const CONFIG_PATCH_PROGRAM = configProgram("patch");
const CONFIG_RESTORE_PROGRAM = configProgram("restore");

/**
 * Read-only preview probe for `modify_config`: never writes, never creates a command request. The directory
 * must resolve to itself, the file is opened O_NOFOLLOW|O_NONBLOCK and must be an unshared regular file owned
 * by the effective user of at most 512 KiB. Computes the raw SHA-256 first, detects binary without emitting
 * content, and masks recognizable secrets BEFORE base64-encoding so raw secrets never land in Agent job stdout.
 */
const CONFIG_PROBE_PROGRAM = compactPython(`import base64,hashlib,json,os,re,stat,sys,zlib
LIM=524288
EU=os.geteuid()
PATS=[
    (re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"),"[REDACTED PRIVATE KEY]"),
    (re.compile(r"(\\b(?:Authorization|Proxy-Authorization)\\s*:\\s*(?:Bearer|Basic|Token)\\s+)[^\\s'\\x22,;]+",re.I),r"\\1[REDACTED]"),
    (re.compile(r"(\\bBearer\\s+)[A-Za-z0-9._~+/=-]{16,}"),r"\\1[REDACTED]"),
    (re.compile(r"\\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\\b"),"[REDACTED_TOKEN]"),
    (re.compile(r"(\\b[a-z][a-z0-9+.-]*://[^/\\s:@]+:)[^/\\s@]+(@)",re.I),r"\\1[REDACTED]\\2"),
    (re.compile(r"(\\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|BOT_TOKEN|CLIENT_SECRET)\\s*[:=]\\s*[\\x22']?)([^\\s'\\x22\`\\x2c;]{4,})([\\x22']?)",re.I),r"\\1[REDACTED]\\3"),
]
def mask(s):
    for rx,rep in PATS:
        s=rx.sub(rep,s)
    return s
def out(**k):
    sys.stdout.write("${CONFIG_PROBE_MARKER} "+json.dumps(k,sort_keys=True)+"\\n")
    sys.stdout.flush()
    sys.exit(0)
def seclines(t):
    r=[];pem=False
    for i,l in enumerate(t.split("\\n"),1):
        b="-----BEGIN" in l and "PRIVATE KEY-----" in l
        e="-----END" in l and "PRIVATE KEY-----" in l
        if pem or b or e or mask(l)!=l:
            r.append((i,l))
        if b and not e:
            pem=True
        elif e:
            pem=False
    return r
def lcount(t):
    return len(t.split("\\n"))-(1 if t.endswith("\\n") or t=="" else 0)
NON=sys.argv[2] if len(sys.argv)>2 else ""
ED=json.loads(zlib.decompress(base64.b64decode(sys.argv[3],validate=True)).decode("utf-8")) if len(sys.argv)>3 else None
def dg(l):
    return hashlib.sha256((NON+"\\n"+l).encode("utf-8")).hexdigest()[:20]
p=sys.argv[1]
d,n=os.path.split(p)
NF=os.O_NOFOLLOW|os.O_NOCTTY|os.O_CLOEXEC
try:
    dfd=os.open(d,os.O_RDONLY|os.O_DIRECTORY|NF)
    try:
        real=os.readlink(os.path.join(os.sep,"proc","self","fd",str(dfd)))
    except OSError:
        real=os.path.realpath(d)
    if real!=d:
        out(ok=False,error="symlinked_path")
    try:
        fd=os.open(n,os.O_RDONLY|os.O_NONBLOCK|NF,dir_fd=dfd)
    except FileNotFoundError:
        out(ok=True,exists=False)
    s=os.fstat(fd)
    if not stat.S_ISREG(s.st_mode):
        out(ok=False,error="not_regular_file")
    if s.st_nlink!=1:
        out(ok=False,error="hardlinked_file")
    if s.st_uid!=EU:
        if EU!=0:
            out(ok=False,error="untrusted_target")
        ds=os.fstat(dfd)
        if ds.st_uid not in (0,s.st_uid) or (ds.st_mode&0o002)!=0:
            out(ok=False,error="untrusted_target")
    if s.st_size>LIM:
        out(ok=False,error="file_too_large")
    b=bytearray()
    while True:
        c=os.read(fd,65536)
        if not c:
            break
        b+=c
        if len(b)>LIM:
            out(ok=False,error="file_too_large")
    raw=bytes(b)
    dig=hashlib.sha256(raw).hexdigest()
    if b"\\x00" in raw:
        out(ok=True,exists=True,size=len(raw),sha256=dig,mode=stat.S_IMODE(s.st_mode),binary=True)
    try:
        txt=raw.decode("utf-8")
    except UnicodeDecodeError:
        out(ok=True,exists=True,size=len(raw),sha256=dig,mode=stat.S_IMODE(s.st_mode),binary=True)
    sb=seclines(txt)
    x={"lines":lcount(txt),"secret":[[i,dg(l)] for i,l in sb[:400]],"secretCount":len(sb)}
    if ED is None:
        out(ok=True,exists=True,size=len(raw),sha256=dig,mode=stat.S_IMODE(s.st_mode),masked=True,content=base64.b64encode(mask(txt).encode("utf-8")).decode(),**x)
    cur=txt;at=[]
    for k,(o,n) in enumerate(ED):
        c=cur.count(o)
        if c!=1:
            out(ok=True,exists=True,size=len(raw),sha256=dig,mode=stat.S_IMODE(s.st_mode),masked=True,content="",patch={"ok":False,"index":k,"error":"ambiguous" if c else "no_match","count":min(c,99)},**x)
        at.append(cur[:cur.index(o)].count("\\n")+1)
        cur=cur.replace(o,n)
    pool={}
    for l in cur.split("\\n"):
        pool[l]=pool.get(l,0)+1
    mod=[]
    was={}
    for i,l in sb:
        was[l]=was.get(l,0)+1
        if pool.get(l,0)>0:
            pool[l]-=1
        else:
            mod.append(i)
    add=0
    for i,l in seclines(cur):
        if was.get(l,0)>0:
            was[l]-=1
        else:
            add+=1
    enc=cur.encode("utf-8")
    out(ok=True,exists=True,size=len(raw),sha256=dig,mode=stat.S_IMODE(s.st_mode),masked=True,content="",patch={"ok":True,"afterSha256":hashlib.sha256(enc).hexdigest(),"afterSize":len(enc),"afterLines":lcount(cur),"at":at,"secretModified":mod[:50],"secretModifiedCount":len(mod),"secretAdded":add},**x)
except OSError as e:
    out(ok=False,error="os_error",detail=e.strerror or "")`);

/**
 * The read-only preview probe for one config path; null when the path is refused or protected.
 *
 * `nonce` keys the digests of the file's secret-bearing lines (compared with the proposed content, so a masked
 * diff can never hide that a secret line changes). With `edits` the probe also applies the patch to the real
 * file in memory, on the server: it answers whether every replacement matches exactly once, where, and the digest
 * of the result, never the content.
 */
export function buildConfigProbeCommand(rawPath: unknown, options?: { nonce?: string; edits?: readonly ConfigPatchEdit[] }): string | null {
  const classification = classifyConfigWritePath(rawPath);
  // A protected file is never read for a preview.
  if (!classification.allowed || classification.protected) return null;
  const nonce = options?.nonce && /^[A-Za-z0-9]{8,64}$/.test(options.nonce) ? options.nonce : "";
  const base = `python3 -I -c ${shellQuote(CONFIG_PROBE_PROGRAM)} ${shellQuote(classification.path)}`;
  if (options?.edits) return `${base} ${shellQuote(nonce)} ${encodeConfigPatch(options.edits)}`;
  return nonce ? `${base} ${nonce}` : base;
}

function buildConfigWriteCommand(params: Record<string, unknown>): string | null {
  const classification = classifyConfigWritePath(params.configPath);
  const changeId = typeof params.changeId === "string" ? params.changeId : "";
  if (!classification.allowed || !CONFIG_CHANGE_ID_REGEX.test(changeId)) return null;
  // A protected file is never read for the preview, so it has no reviewed digest to compare against.
  const expected = classification.protected ? "*" : normalizeExpectedBefore(params.expectedBeforeSha256);
  let payload: string;
  // "-": the payload is the whole new content. Otherwise the payload is a patch, applied on the server to the
  // file as it is then, and this is the digest the reviewed result must have ("*" when it was never read).
  let patchMode = "-";
  if (params.edits !== undefined) {
    // A patch and a whole content never travel together: which one would run must not be a guess.
    if (params.content !== undefined) return null;
    const patch = normalizeConfigPatchEdits(params.edits);
    if (!("edits" in patch)) return null;
    payload = encodeConfigPatch(patch.edits);
    patchMode = typeof params.patchAfterSha256 === "string" && SHA256_HEX_REGEX.test(params.patchAfterSha256) ? params.patchAfterSha256 : "*";
  } else {
    const content = normalizeConfigContentForWrite(params.content);
    if (content === null) return null;
    payload = deflateSync(Buffer.from(content, "utf8"), { level: 9 }).toString("base64");
  }
  return [
    "python3 -I -c",
    // The patch step travels only with a patch: a whole content keeps every character the command may take.
    shellQuote(patchMode === "-" ? CONFIG_WRITE_PROGRAM : CONFIG_PATCH_PROGRAM),
    "write",
    shellQuote(classification.path),
    payload,
    shellQuote(expected),
    changeId,
    classification.protected ? "1" : "0",
    ...(patchMode === "-" ? [] : [shellQuote(patchMode)]),
  ].join(" ");
}

/**
 * `read_file`: one page of a text file, read from the descriptor OPEN_READABLE_TARGET checked and handed over as
 * stdin. The first line printed is `VCH_READ_META {json}` (the file's own content can never come first), then the
 * lines themselves. Arguments: start line, line limit, tail count (0 = read from the start line), byte budget.
 *
 * It replaces `tail -n 100`, which returned the end of the file with nothing to say that the rest was missing:
 * a model then rewrote whole files from their last hundred lines.
 * - binary files (NUL in the first 32 KiB) are reported, never printed;
 * - whole lines only, within the byte budget (a first line longer than the budget is cut and flagged);
 * - lines are counted to the end of the file (up to 64 MiB; beyond that the total is unknown, never guessed);
 * - a private key block is withheld here, on the host: every line from `-----BEGIN ... PRIVATE KEY-----` to its
 *   `-----END` line is printed as `[REDACTED PRIVATE KEY]`. The block is followed from line 1, whatever page was
 *   asked for: a page that starts inside a key has no BEGIN line for the output masker to find, and its base64
 *   would reach the model as ordinary text. Where the start of the file is skipped (the tail of a file past
 *   64 MiB) an END line without its BEGIN withholds every line held before it as well.
 */
const READ_FILE_PROGRAM = compactPython(`import collections,json,os,sys
S,L,T,B=[int(x) for x in sys.argv[1:5]]
CAP=67108864
O=sys.stdout.buffer
def meta(**k):
    O.write(("${READ_FILE_META_MARKER} "+json.dumps(k,sort_keys=True)+"\\n").encode("utf-8"))
f=os.fdopen(0,"rb")
size=os.fstat(0).st_size
if b"\\0" in f.read(32768):
    meta(binary=True,sizeBytes=size)
    O.flush()
    sys.exit(0)
f.seek(0)
rows=[];n=0;known=True;cut=False;used=0;pem=False
R=b"[REDACTED PRIVATE KEY]"
def red(line):
    global pem
    b=b"-----BEGIN" in line and b"PRIVATE KEY-----" in line
    e=b"-----END" in line and b"PRIVATE KEY-----" in line
    orphan=e and not b and not pem
    if pem or b or e:
        line=R+(b"\\r\\n" if line.endswith(b"\\r\\n") else b"\\n" if line.endswith(b"\\n") else b"")
    if b and not e:
        pem=True
    elif e:
        pem=False
    return line,orphan
if T>0:
    if size>CAP:
        known=False
        f.seek(size-4194304)
        f.readline()
    q=collections.deque(maxlen=T)
    for line in f:
        n+=1
        line,orphan=red(line)
        if orphan and not known:
            q=collections.deque([(i,R+b"\\n") for i,_ in q],maxlen=T)
        q.append((n,line))
    for item in reversed(q):
        if rows and used+len(item[1])>B:
            break
        rows.append(item)
        used+=len(item[1])
    rows.reverse()
    before=(not known) or (bool(rows) and rows[0][0]>1)
    after=False
else:
    full=False;seen=0
    for line in f:
        n+=1
        seen+=len(line)
        line,_=red(line)
        if n>=S and not full:
            if len(rows)>=L or (rows and used+len(line)>B):
                full=True
            else:
                rows.append((n,line))
                used+=len(line)
        if full and seen>CAP:
            known=False
            break
    before=S>1 and n>0
    after=full
if rows and len(rows[0][1])>B:
    rows[0]=(rows[0][0],rows[0][1][:B])
    cut=True
num=known or T==0
meta(totalLines=n if known else None,startLine=rows[0][0] if rows and num else None,endLine=rows[-1][0] if rows and num else None,returnedLines=len(rows),moreBefore=before,moreAfter=after,lineCut=cut,truncated=bool(before or after or cut),sizeBytes=size)
for _,line in rows:
    O.write(line)
O.flush()`);

/** The header and the content of a `read_file` answer (no header: the output as it came). */
export function parseReadFileOutput(stdout: string | null | undefined): { meta: Record<string, unknown> | null; content: string } {
  const text = stdout ?? "";
  const prefix = `${READ_FILE_META_MARKER} `;
  if (!text.startsWith(prefix)) return { meta: null, content: text };
  const end = text.indexOf("\n");
  try {
    const parsed: unknown = JSON.parse(text.slice(prefix.length, end === -1 ? undefined : end));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { meta: null, content: text };
    return { meta: parsed as Record<string, unknown>, content: end === -1 ? "" : text.slice(end + 1) };
  } catch {
    return { meta: null, content: text };
  }
}

export type ReadFileRange = { startLine: number; limit: number; tail: number };

/** The page a `read_file` call asks for, or null when its arguments are not valid. */
export function normalizeReadFileRange(params: Record<string, unknown>): ReadFileRange | null {
  const integer = (value: unknown, max: number): number | null | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
  };
  // `offset` and `head` are accepted as other names of the same two numbers.
  const startLine = integer(params.startLine ?? params.offset, 100_000_000);
  const limit = integer(params.limit ?? params.head, MAX_READ_FILE_LINES);
  const tail = integer(params.tail, MAX_READ_FILE_LINES);
  if (startLine === null || limit === null || tail === null) return null;
  // The end of the file or a page from a line: never both.
  if (tail !== undefined && startLine !== undefined) return null;
  return { startLine: startLine ?? 1, limit: limit ?? MAX_READ_FILE_LINES, tail: tail ?? 0 };
}

function buildConfigRestoreCommand(params: Record<string, unknown>): string | null {
  const classification = classifyConfigWritePath(params.configPath);
  const backupId = typeof params.backupId === "string" ? params.backupId : "";
  if (!classification.allowed || !CONFIG_CHANGE_ID_REGEX.test(backupId)) return null;
  const expected = params.force === true
    ? "*"
    : typeof params.expectedAfterSha256 === "string" && SHA256_HEX_REGEX.test(params.expectedAfterSha256)
      ? params.expectedAfterSha256
      : null;
  // Without a digest to compare against, a restore must be explicitly forced.
  if (expected === null) return null;
  return [
    "python3 -I -c",
    shellQuote(CONFIG_RESTORE_PROGRAM),
    "restore",
    shellQuote(classification.path),
    backupId,
    shellQuote(expected),
    // The server's own classification, never the backup's metadata alone: a protected (credential-shaped) file is
    // restored with mode 0600 whatever mode the original had; only a standard file gets its original mode back.
    classification.protected ? "1" : "0",
  ].join(" ");
}

// ── Windows (Agent only): fixed, non-interactive PowerShell programs ──

/** Windows service names accepted by `check_service_status` (no quotes, wildcards or separators). */
export const WINDOWS_SERVICE_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** A PowerShell program run by the Windows Agent (which starts commands under `cmd.exe /c`). */
export function encodePowerShellProgram(script: string): string {
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
}

/** Fixed status summary: no value of the request is interpolated into it. */
export const WINDOWS_STATUS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$os = Get-CimInstance -ClassName Win32_OperatingSystem
$cs = Get-CimInstance -ClassName Win32_ComputerSystem
$cpu = Get-CimInstance -ClassName Win32_Processor | Measure-Object -Property LoadPercentage -Average
$up = (Get-Date) - $os.LastBootUpTime
'=== OS ==='
'{0} {1} (build {2})' -f $os.Caption, $os.Version, $os.BuildNumber
'Host: {0}' -f $cs.Name
'=== UPTIME ==='
'{0}d {1}h {2}m (since {3:u})' -f $up.Days, $up.Hours, $up.Minutes, $os.LastBootUpTime.ToUniversalTime()
'=== CPU ==='
'Load: {0}% across {1} logical processors' -f [math]::Round([double]$cpu.Average, 1), $cs.NumberOfLogicalProcessors
'=== MEMORY ==='
$totalMb = [math]::Round([double]$os.TotalVisibleMemorySize / 1024)
$freeMb = [math]::Round([double]$os.FreePhysicalMemory / 1024)
'Total: {0} MB, Used: {1} MB, Free: {2} MB' -f $totalMb, ($totalMb - $freeMb), $freeMb
'=== DISK ==='
Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
  '{0} {1:N1} GB free of {2:N1} GB' -f $_.DeviceID, ([double]$_.FreeSpace / 1GB), ([double]$_.Size / 1GB)
}`;

/** Fixed service probe; the (strictly validated) name is the only value placed in it, as a literal. */
export function windowsServiceStatusScript(serviceName: string): string | null {
  if (!WINDOWS_SERVICE_NAME_REGEX.test(serviceName)) return null;
  return String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$name = '${serviceName}'
$svc = Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $name + "'")
if (-not $svc) { [Console]::Error.WriteLine('Service not found: ' + $name); exit 4 }
'Name: ' + $svc.Name
'DisplayName: ' + $svc.DisplayName
'State: ' + $svc.State
'StartMode: ' + $svc.StartMode
'Status: ' + $svc.Status
'ProcessId: ' + $svc.ProcessId`;
}

/** Hosted tools a Windows Agent target supports; every other tool is Linux-only. */
export const WINDOWS_SUPPORTED_ACTION_TYPES: ReadonlySet<HostedActionType> = new Set<HostedActionType>([
  "get_status",
  "check_service_status",
  "execute_command",
]);

function buildWindowsCommand(actionType: HostedActionType, params: Record<string, unknown>): string | null {
  switch (actionType) {
    case "get_status":
      return encodePowerShellProgram(WINDOWS_STATUS_SCRIPT);
    case "check_service_status": {
      const name = typeof params.serviceName === "string" ? params.serviceName.trim() : "";
      const script = windowsServiceStatusScript(name);
      return script ? encodePowerShellProgram(script) : null;
    }
    case "execute_command": {
      // The reviewed command, exactly: never wrapped, quoted or otherwise changed.
      const command = normalizeShellLiteral(params.command);
      return command?.trim() ? command : null;
    }
    default:
      return null;
  }
}

function normalizePortMappings(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") return null;
  const mappings = value.trim().split(/\s+/).filter(Boolean);
  if (mappings.length > 20) return null;
  for (const mapping of mappings) {
    if (!/^\d{1,5}:\d{1,5}(?:\/[A-Za-z]+)?$/.test(mapping)) return null;
    const [host, containerWithProto] = mapping.split(":");
    const container = containerWithProto?.split("/")[0];
    const hostPort = Number(host);
    const containerPort = Number(container);
    if (!isValidTcpPort(hostPort) || !isValidTcpPort(containerPort)) return null;
  }
  return mappings.join(" ");
}

function normalizeEnvVars(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > 5000) return null;
  try {
    const envObj = JSON.parse(value) as unknown;
    if (!envObj || typeof envObj !== "object" || Array.isArray(envObj)) return null;
    return Object.entries(envObj as Record<string, unknown>)
      .map(([key, rawValue]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) throw new Error("invalid env key");
        if (typeof rawValue !== "string" && typeof rawValue !== "number" && typeof rawValue !== "boolean") throw new Error("invalid env value");
        return `-e ${key}=${shellQuote(String(rawValue))}`;
      })
      .join(" ");
  } catch {
    return null;
  }
}

export function buildCommand(actionType: HostedActionType, params: Record<string, unknown>, dialect?: OsDialect, operatingSystem = "LINUX"): string | null {
  // Windows targets are Agent-managed and get their own fixed PowerShell programs (or the verbatim command).
  if (operatingSystem === "WINDOWS") return buildWindowsCommand(actionType, params);
  // Every command below runs in a POSIX shell.
  if (operatingSystem !== "LINUX") return null;
  const sm = dialect?.serviceManager ?? "systemd";
  const sudo = dialect?.sudoPattern ?? "sudo -n";
  switch (actionType) {
    case "get_status":
      return "echo '=== UPTIME ===' && uptime && echo '=== MEMORY ===' && free -h && echo '=== DISK ===' && df -h / && echo '=== CPU ===' && top -bn1 | head -5";

    case "read_logs": {
      // The same rules as the other read tools (A7-01): `tail /etc/shadow` used to pass as a "log".
      const logPath = normalizeReadablePath(normalizeLogPath(params.logPath));
      const tail = normalizeTail(params.tail);
      const filter = normalizeFilter(params.filter);
      if (!logPath || !tail || filter === null) return null;
      let cmd = `${openReadableTarget(logPath, "file")} tail -n ${tail}`;
      if (filter) cmd += ` | grep -F -i -- ${shellQuote(filter)}`;
      return cmd;
    }

    case "execute_command": {
      const command = normalizeShellLiteral(params.command);
      return command?.trim() ? command : null;
    }

    case "list_docker_containers":
      return "docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'";

    case "list_files": {
      const path = normalizeReadablePath(params.path);
      if (!path) return null;
      const list = `import itertools, os, stat
with os.scandir(".") as entries:
    for entry in itertools.islice(entries, 200):
        info = entry.stat(follow_symlinks=False)
        print(stat.filemode(info.st_mode)[0].replace("-", "f"), info.st_size, entry.name, sep="\\t")`;
      return `${openReadableTarget(path, "directory")} python3 -I -c ${shellQuote(list)}`;
    }

    case "search_files": {
      const path = normalizeReadablePath(params.path);
      const query = normalizeLiteralQuery(params.query);
      const pattern = normalizeFilePattern(params.filePattern);
      if (!path || !query || !pattern) return null;
      // Never start a recursive walk inside a secret store or container/cluster state tree (D6-01).
      if (isProtectedSearchRoot(path)) return null;
      // Start in a checked directory; the walker prunes every protected tree on the way down and checks each
      // file (by name, full path and opened descriptor) before reading it (A7-01, D6-01, P1-9). Results keep the
      // caller's absolute paths.
      const displayPrefix = path === "/" ? "" : path;
      return `${openReadableTarget(path, "tree")} python3 -I -c ${shellQuote(SEARCH_TREE_PROGRAM)} ${shellQuote(query)} ${shellQuote(pattern)} ${shellQuote(displayPrefix)}`;
    }

    case "read_file": {
      const filePath = normalizeReadablePath(params.filePath);
      const range = normalizeReadFileRange(params);
      if (!filePath || !range) return null;
      return `${openReadableTarget(filePath, "file")} python3 -I -c ${shellQuote(READ_FILE_PROGRAM)} ${range.startLine} ${range.limit} ${range.tail} ${READ_FILE_BYTE_BUDGET}`;
    }

    case "get_docker_logs": {
      const containerId = normalizeIdentifier(params.containerId);
      const tail = normalizeTail(params.tail ?? 100);
      if (!containerId || !tail) return null;
      return `docker logs --tail ${tail} -- ${shellQuote(containerId)} 2>&1`;
    }

    case "check_service_status": {
      const svc = normalizeIdentifier(params.serviceName);
      if (!svc) return null;
      return serviceCommand(sm, "status", svc, sudo);
    }

    case "restart_service": {
      const svc = normalizeIdentifier(params.serviceName);
      if (!svc) return null;
      return `${serviceCommand(sm, "restart", svc, sudo)} && ${serviceCommand(sm, "status", svc, sudo)}`;
    }

    case "modify_config":
      // Atomic write with a verified backup; refused and malformed paths build nothing.
      return buildConfigWriteCommand(params);

    case "rollback_config":
      return buildConfigRestoreCommand(params);

    case "deploy_docker": {
      const img = normalizeDockerImage(params.imageName);
      const name = normalizeIdentifier(params.containerName);
      const ports = normalizePortMappings(params.ports);
      const envFlag = normalizeEnvVars(params.envVars);
      if (!img || !name || ports === null || envFlag === null) return null;
      const portFlag = ports ? ports.split(" ").map((port) => `-p ${port}`).join(" ") : "";
      return ["docker run -d", `--name ${name}`, portFlag, envFlag, img].filter(Boolean).join(" ");
    }

    default:
      return null;
  }
}
