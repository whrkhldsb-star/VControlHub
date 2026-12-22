import { deflateSync } from "node:zlib";

import { shellQuote } from "@/lib/shell-quote";
import { CONFIG_CHANGE_ID_REGEX, normalizeExpectedBefore, SHA256_HEX_REGEX } from "../config-write-policy";
import { classifyConfigWritePath } from "@/lib/command";
import { MAX_CONFIG_PATCH_EDITS } from "../hosted-tools";
import { compactPython, normalizeShellLiteral } from "./command-text";
import { CONFIG_PATCH_PROGRAM, CONFIG_RESTORE_PROGRAM, CONFIG_WRITE_PROGRAM } from "./config-programs";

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

/** First token of the one-line JSON answer of the read-only preview probe. */
export const CONFIG_PROBE_MARKER = "VCH_CONFIG_PROBE";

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
    (re.compile(r"(\\b[a-z][a-z0-9+.-]*://[^/\\s:@]*:)[^/\\s@]+(@)",re.I),r"\\1[REDACTED]\\2"),
    (re.compile(r"(\\b(?:[A-Z0-9_]*_(?:PASS|PWD|TOKEN|KEY|CREDENTIALS?|SALT|DSN)|PASS|TOKEN)=[\\x22']?)(?!\\[REDACTED)[^\\s'\\x22\`\\x2c;]{4,}"),r"\\1[REDACTED]"),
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

export function buildConfigWriteCommand(params: Record<string, unknown>): string | null {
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

export function buildConfigRestoreCommand(params: Record<string, unknown>): string | null {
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
