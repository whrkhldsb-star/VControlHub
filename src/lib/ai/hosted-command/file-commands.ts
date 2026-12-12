import { shellQuote } from "@/lib/shell-quote";
import {
  isSensitiveRemotePath,
  PSEUDO_FILESYSTEM_ROOTS,
  SENSITIVE_FILE_GLOBS,
  SENSITIVE_FILE_NAMES,
  SENSITIVE_PATH_SEGMENTS,
  SENSITIVE_SYSTEM_PATHS,
} from "@/lib/command/sensitive-paths";
import { MAX_READ_FILE_LINES } from "../hosted-tools";
import { compactPython, normalizeTail } from "./command-text";

export { isSensitiveRemotePath };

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

/**
 * Canonical absolute path: `//etc/shadow`, `/./etc/shadow` and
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
 * per-user credential stores this covers the system secret stores behind SENSITIVE_SYSTEM_PATHS:
 * `/run/secrets`, `/etc/wireguard`, `/etc/kubernetes`, `/etc/rancher/k3s`, kubelet/rancher state.
 */
const SEARCH_EXCLUDED_DIRS = [
  ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".azure", "gcloud", "sudoers.d", "proc", "sys", "dev",
  "secrets", "wireguard", "kubernetes", "k3s", "rancher", "kubelet",
];
/** File names a recursive search skips because they hold cluster credentials or container env secrets. */
const SEARCH_EXCLUDED_FILES = ["admin.conf", "k3s.yaml", "config.v2.json", "kubeconfig", "*.kubeconfig"];
/**
 * Trees a recursive search may not start in at all: runtime secret mounts, container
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
 * The recursive literal search. It runs in the directory OPEN_READABLE_TARGET checked and opened, and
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

/** First token of the first line `read_file` prints: what part of the file follows. */
export const READ_FILE_META_MARKER = "VCH_READ_META";
/** Bytes of file content one `read_file` call returns at most (whole lines; a longer first line is cut). */
export const READ_FILE_BYTE_BUDGET = 12_000;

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

export function buildReadLogsCommand(params: Record<string, unknown>): string | null {
  // The same rules as the other read tools: `tail /etc/shadow` used to pass as a "log".
  const logPath = normalizeReadablePath(normalizeLogPath(params.logPath));
  const tail = normalizeTail(params.tail);
  const filter = normalizeFilter(params.filter);
  if (!logPath || !tail || filter === null) return null;
  let cmd = `${openReadableTarget(logPath, "file")} tail -n ${tail}`;
  if (filter) cmd += ` | grep -F -i -- ${shellQuote(filter)}`;
  return cmd;
}

export function buildListFilesCommand(params: Record<string, unknown>): string | null {
  const path = normalizeReadablePath(params.path);
  if (!path) return null;
  const list = `import itertools, os, stat
with os.scandir(".") as entries:
    for entry in itertools.islice(entries, 200):
        info = entry.stat(follow_symlinks=False)
        print(stat.filemode(info.st_mode)[0].replace("-", "f"), info.st_size, entry.name, sep="\\t")`;
  return `${openReadableTarget(path, "directory")} python3 -I -c ${shellQuote(list)}`;
}

export function buildSearchFilesCommand(params: Record<string, unknown>): string | null {
  const path = normalizeReadablePath(params.path);
  const query = normalizeLiteralQuery(params.query);
  const pattern = normalizeFilePattern(params.filePattern);
  if (!path || !query || !pattern) return null;
  // Never start a recursive walk inside a secret store or container/cluster state tree.
  if (isProtectedSearchRoot(path)) return null;
  // Start in a checked directory; the walker prunes every protected tree on the way down and checks each
  // file (by name, full path and opened descriptor) before reading it. Results keep the
  // caller's absolute paths.
  const displayPrefix = path === "/" ? "" : path;
  return `${openReadableTarget(path, "tree")} python3 -I -c ${shellQuote(SEARCH_TREE_PROGRAM)} ${shellQuote(query)} ${shellQuote(pattern)} ${shellQuote(displayPrefix)}`;
}

export function buildReadFileCommand(params: Record<string, unknown>): string | null {
  const filePath = normalizeReadablePath(params.filePath);
  const range = normalizeReadFileRange(params);
  if (!filePath || !range) return null;
  return `${openReadableTarget(filePath, "file")} python3 -I -c ${shellQuote(READ_FILE_PROGRAM)} ${range.startLine} ${range.limit} ${range.tail} ${READ_FILE_BYTE_BUDGET}`;
}
