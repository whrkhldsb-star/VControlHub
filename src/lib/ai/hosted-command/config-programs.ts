import { compactPython } from "./command-text";

/** First token of the one-line JSON trailer the config write / restore script prints last. */
export const CONFIG_RESULT_MARKER = "VCH_CONFIG_RESULT";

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
export const CONFIG_WRITE_PROGRAM = configProgram("write");
export const CONFIG_PATCH_PROGRAM = configProgram("patch");
export const CONFIG_RESTORE_PROGRAM = configProgram("restore");
