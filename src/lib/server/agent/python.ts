import { AGENT_VERSION } from "../agent-version";
import { MONITOR_SCRIPT } from "../monitor";
import { LINUX_AGENT_CAPABILITIES } from "./constants";

const PYTHON_JOB_EXECUTION = `class Capture(object):
    # One pipe read on its own thread, keeping at most \`limit\` bytes: a command
    # that floods its output cannot exhaust the agent's memory.
    def __init__(self, stream, limit):
        self.limit=limit
        self.data=bytearray()
        self.thread=threading.Thread(target=self.pump, args=(stream,))
        self.thread.daemon=True
        self.thread.start()
    def pump(self, stream):
        try:
            while True:
                chunk=stream.read1(65536)
                if not chunk: break
                room=self.limit-len(self.data)
                if room > 0: self.data+=chunk[:room]
        except Exception: pass
        finally:
            try: stream.close()
            except Exception: pass
    def wait(self, seconds):
        self.thread.join(max(0, seconds))
        return not self.thread.is_alive()
    def release(self):
        # Reported: keep draining a pipe a background process still holds, store nothing.
        self.limit=0
        self.data=bytearray()
def terminate(proc, captures, force=False):
    # The whole group: the shell may have exited while children still own its pipes.
    for sig in ((signal.SIGKILL,) if force else (signal.SIGTERM, signal.SIGKILL)):
        try: os.killpg(proc.pid, sig)
        except OSError: pass
        end=time.monotonic()+5
        try: proc.wait(timeout=5)
        except subprocess.TimeoutExpired: continue
        if all(capture.wait(end-time.monotonic()) for capture in captures): return
def job_heartbeat(job):
    # A long job keeps the hub's metrics fresh too: without them the node read
    # as offline (metrics older than 3 minutes) while its heartbeat arrived.
    global last_metrics
    payload={"version":VERSION,"capabilities":CAPABILITIES,"heartbeatJobId":job["id"]}
    if metrics_due():
        last_metrics=time.monotonic()
        raw=collect_metrics()
        if raw is not None: payload["metricsRaw"]=raw
    return payload
def run(job):
    global defer_stop
    timeout_seconds=max(1,min(int(job.get("timeoutMs",60000))/1000,3600))
    defer_stop+=1
    try:
        proc=subprocess.Popen([SHELL,"-c",job["command"]],env=JOB_ENV,cwd=JOB_DIR,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
    except OSError as exc:
        # A command that cannot start (one argument over 128 KiB: E2BIG) is
        # reported as failed. Unreported, the hub waited out the job's timeout.
        defer_stop-=1
        return {"jobId":job["id"],"stdout":"","stderr":fit("Agent could not start the command: %s" % exc,ERROR_LIMIT),"exitCode":126}
    out=Capture(proc.stdout,OUTPUT_LIMIT)
    err=Capture(proc.stderr,ERROR_LIMIT)
    # Monotonic: a clock step during the job must not stretch or cut its time.
    deadline=time.monotonic()+timeout_seconds
    outcome=None
    held=False
    try:
        defer_stop-=1
        # A stop that arrived while the command was being started.
        if stopping: raise AgentStop()
        while True:
            remaining=deadline-time.monotonic()
            if remaining <= 0:
                outcome="timed out"
                break
            try:
                proc.wait(timeout=min(HEARTBEAT_SECONDS,remaining))
                break
            except subprocess.TimeoutExpired:
                pass
            if time.monotonic() >= deadline:
                outcome="timed out"
                break
            try:
                heartbeat=post(job_heartbeat(job))
            except HubStatus as exc:
                # Only 401 proves the hub revoked the agent token; 403 may come from
                # a transient WAF/CDN challenge and must be retried instead of exiting.
                if exc.status == 401:
                    terminate(proc,(out,err),force=True)
                    sys.exit(0)
                heartbeat={}
            except Exception:
                heartbeat={}
            if heartbeat.get("cancelled"):
                outcome="cancelled"
                break
        if outcome is None:
            # The shell has ended. A process it left in the background may hold
            # the output pipes for as long as it runs: reading to their end
            # waited for it, until the job's timeout killed it.
            grace_end=time.monotonic()+min(OUTPUT_GRACE_SECONDS,max(0,deadline-time.monotonic()))
            held=not (out.wait(grace_end-time.monotonic()) and err.wait(grace_end-time.monotonic()))
        # From here the result is put together: a stop now is noted, and the
        # caller hands the result in before it leaves.
        defer_stop+=1
    except AgentStop:
        outcome="stopped"
        defer_stop+=1
    if outcome is not None: terminate(proc,(out,err))
    code=proc.poll()
    # A signal shows as a negative code; the hub takes 0-255, as a shell reports it.
    if code is None: code=137
    elif code < 0: code=min(255,128-code)
    result={"jobId":job["id"],"stdout":fit(bytes(out.data),OUTPUT_LIMIT),"stderr":fit(bytes(err.data),ERROR_LIMIT),"exitCode":code}
    if outcome == "cancelled": result.update(stderr="Agent command cancelled",exitCode=130)
    elif outcome == "timed out": result.update(stderr="Agent command timed out",exitCode=124)
    elif outcome == "stopped": result.update(stderr="Agent stopped (service stop or restart) while the command ran",exitCode=143)
    elif held: result["stderr"]=fit(result["stderr"]+("\\n" if result["stderr"] else "")+"[agent] output written after the command ended was not collected: a process it left in the background kept the output open",ERROR_LIMIT)
    out.release()
    err.release()
    defer_stop-=1
    return result`;

const PYTHON_UPDATE_AND_SHUTDOWN = `def apply_update(update):
    # The hub's build with this agent's own token, swapped in place: the
    # process restarts itself (same PID), so the service is not restarted and
    # processes that jobs left running are not killed with it.
    global update_error
    version=str(update.get("version") or "")
    if not version or version == VERSION: return
    if time.monotonic()-update_failed.get(version,-UPDATE_RETRY_SECONDS) < UPDATE_RETRY_SECONDS: return
    temp=SCRIPT+".new"
    try:
        lines=base64.b64decode(update["script"]).decode("utf-8").split("\\n")
        marks=[i for i, line in enumerate(lines) if line.startswith("TOKEN=")]
        if len(marks) != 1 or lines[marks[0]] != "TOKEN="+json.dumps(PLACEHOLDER): raise ValueError("no token placeholder")
        if "VERSION="+json.dumps(version) not in lines: raise ValueError("version mismatch")
        lines[marks[0]]="TOKEN="+json.dumps(TOKEN)
        source="\\n".join(lines)
        compile(source, SCRIPT, "exec")
        fd=os.open(temp, os.O_WRONLY|os.O_CREAT|os.O_TRUNC, 0o700)
        with os.fdopen(fd, "w") as handle:
            handle.write(source)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp, 0o700)
        os.replace(temp, SCRIPT)
    except Exception as exc:
        update_error=("self-update to %s failed: %s" % (version, exc))[:1000]
        update_failed[version]=time.monotonic()
        try: os.unlink(temp)
        except OSError: pass
        return
    try:
        if conn: conn.close()
    except Exception: pass
    try:
        os.execv(sys.executable, [sys.executable, SCRIPT])
    except OSError as exc:
        update_error=("self-update to %s installed; restart failed: %s" % (version, exc))[:1000]
        update_failed[version]=time.monotonic()
def shutdown():
    # Hand in a finished job's result without taking a new job, then leave.
    global conn
    if pending is not None:
        try:
            conn=None
            if not receipt_saved: save_receipt(pending)
            post({"version":VERSION,"capabilities":CAPABILITIES,"result":pending,"stopping":True}, timeout=10)
            save_receipt(None)
        except BaseException: pass
    sys.exit(0)`;

// compat(remove by 2027-06-30): legacy script agent sunset
export function buildAgentPython(hubUrl: string, token: string, recoveryScript?: string) {
  const endpoint = new URL("/api/agent/v1/poll", hubUrl).toString();
  return `#!/usr/bin/env python3
import base64, hashlib, tempfile, http.client, json, os, pwd, signal, subprocess, sys, threading, time, urllib.parse
ENDPOINT=${JSON.stringify(endpoint)}
TOKEN=${JSON.stringify(token)}
MONITOR=${JSON.stringify(MONITOR_SCRIPT)}
VERSION=${JSON.stringify(AGENT_VERSION)}
CAPABILITIES=${JSON.stringify([...LINUX_AGENT_CAPABILITIES])}
HEARTBEAT_SECONDS=20
OUTPUT_LIMIT=8388608
ERROR_LIMIT=1048576
# After the shell ends, how long a process it left in the background may keep
# the output pipes before the job is reported without waiting for it.
OUTPUT_GRACE_SECONDS=10
UPDATE_RETRY_SECONDS=600
REJECTED="Agent result rejected by the hub"
# Split so that the only line holding the joined text is a template's TOKEN line.
PLACEHOLDER="__VCH_"+"AGENT_TOKEN__"
SCRIPT=os.path.realpath(sys.argv[0])
# Jobs run in bash where there is one, as they do over SSH (root's login shell
# on most systems): through /bin/sh (dash on Debian/Ubuntu) "set -o pipefail"
# failed outright and bash syntax ({1..3}, [[ ]]) gave other results.
SHELL="/bin/bash" if os.access("/bin/bash", os.X_OK) else "/bin/sh"
def job_environment():
    # A login's environment and directory, as SSH gives a command: systemd
    # starts a root service with no HOME, so "$HOME/.ssh" (the key install
    # template) was "/.ssh", and jobs ran in / instead of the home directory.
    env=dict(os.environ)
    try:
        account=pwd.getpwuid(os.getuid())
        for key, value in (("HOME", account.pw_dir), ("USER", account.pw_name), ("LOGNAME", account.pw_name)):
            if not env.get(key): env[key]=value
    except KeyError: pass
    if not env.get("SHELL"): env["SHELL"]=SHELL
    return env, (env["HOME"] if os.path.isdir(env.get("HOME") or "") else "/")
JOB_ENV, JOB_DIR = job_environment()
receipt_dir=os.path.dirname(SCRIPT)
receipt_path=os.path.join(receipt_dir,"receipt-"+hashlib.sha256(TOKEN.encode()).hexdigest()+".json")
def save_receipt(value):
    if value is None:
        try: os.unlink(receipt_path)
        except FileNotFoundError: pass
    else:
        fd,name=tempfile.mkstemp(dir=receipt_dir,prefix=".receipt-")
        try:
            with os.fdopen(fd,"w") as f:
                json.dump(value,f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(name,receipt_path)
        finally:
            if os.path.exists(name): os.unlink(name)
    directory=os.open(receipt_dir,os.O_DIRECTORY)
    try: os.fsync(directory)
    finally: os.close(directory)
try:
    with open(receipt_path) as f: pending=json.load(f)
except FileNotFoundError: pending=None
receipt_saved=True
authenticated=False
last_metrics=None
metrics_error=None
update_error=None
update_failed={}
stopping=False
# Above zero while a command is being started or its result is put together.
defer_stop=0
parts=urllib.parse.urlsplit(ENDPOINT)
conn=None
class HubStatus(Exception):
    def __init__(self, status):
        Exception.__init__(self, "hub returned %s" % status)
        self.status=status
class AgentStop(BaseException):
    pass
def on_stop(signum, frame):
    # systemd stops or restarts the service: stop the job, report it, leave.
    global stopping
    if stopping: return
    stopping=True
    # Raised between starting a command and watching it, the stop left run()
    # with the command still running and no result: nobody ended it and the
    # hub waited out its lease. There it is only noted; run() acts on it.
    if defer_stop: return
    raise AgentStop()
def connect(timeout=35):
    cls=http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    return cls(parts.hostname, parts.port, timeout=timeout)
def text(value):
    if value is None: return ""
    return value.decode(errors="replace") if isinstance(value, bytes) else value
def post(payload, timeout=35):
    global conn
    body=json.dumps(payload).encode()
    if conn is None: conn=connect(timeout)
    try:
        # Named explicitly: edge networks block some library defaults (Python-urllib).
        conn.request("POST", parts.path, body, {"Authorization":"Bearer "+TOKEN,"Content-Type":"application/json","Content-Length":str(len(body)),"User-Agent":"VControlHub-Agent/"+VERSION+" (linux)"})
        response=conn.getresponse(); data=response.read()
    except BaseException:
        # http.client resets itself only on ConnectionError: after a read
        # timeout every later request raised CannotSendRequest, and a job's
        # heartbeats (cancellation, metrics) failed until the job ended.
        try: conn.close()
        except Exception: pass
        conn=None
        raise
    if response.status != 200: raise HubStatus(response.status)
    return json.loads(text(data) or "{}")
def fit(value, limit):
    # The hub caps the JSON body, where escapes grow non-ASCII and control
    # characters up to six bytes each: cut by the encoded size.
    value=text(value)[:limit]
    while value and len(json.dumps(value)) > limit+2: value=value[:len(value)*4//5]
    return value
def metrics_due():
    return last_metrics is None or time.monotonic()-last_metrics >= 60
def collect_metrics():
    # A slow or failing collection must not cost the heartbeat.
    global metrics_error
    try:
        result=subprocess.run(["/bin/sh","-c",MONITOR],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15)
        metrics_error=None
        return text(result.stdout)[:64000]
    except Exception as exc:
        metrics_error=("metrics collection failed: %s" % exc)[:1000]
        return None
${PYTHON_JOB_EXECUTION}
${PYTHON_UPDATE_AND_SHUTDOWN}
try: signal.signal(signal.SIGTERM, on_stop)
except ValueError: pass
while True:
    try:
        try:
            payload={"version":VERSION,"capabilities":CAPABILITIES}
            if pending is not None:
                if not receipt_saved:
                    save_receipt(pending)
                    receipt_saved=True
                payload["result"]=pending
            if metrics_due():
                last_metrics=time.monotonic()
                raw=collect_metrics()
                if raw is not None: payload["metricsRaw"]=raw
            problems=[problem for problem in (metrics_error, update_error) if problem]
            if problems: payload["error"]="; ".join(problems)[:1000]
            recent=[version for version, at in update_failed.items() if time.monotonic()-at < UPDATE_RETRY_SECONDS]
            if recent: payload["updateFailed"]=recent[-1]
            try:
                message=post(payload)
                ${recoveryScript ? `if not authenticated:
                    try: os.remove(${JSON.stringify(recoveryScript)})
                    except OSError: pass
                ` : ""}authenticated=True
            except HubStatus as exc:
                if exc.status == 400 and pending is not None:
                    # Send a bounded failure receipt if the hub rejects the original payload.
                    receipt_saved=False
                    pending={"jobId":pending["jobId"],"stdout":"","stderr":REJECTED,"exitCode":1}
                raise
            if pending is not None: save_receipt(None)
            pending=None
            job=message.get("job")
            if job:
                pending=run(job)
                receipt_saved=False
                save_receipt(pending)
                receipt_saved=True
            elif message.get("update"): apply_update(message["update"])
            else: time.sleep(max(1,min(int(message.get("pollAfterMs",5000))/1000,30)))
            if stopping: shutdown()
        except Exception as exc:
            try:
                if conn: conn.close()
            except Exception: pass
            conn=None
            status=getattr(exc,"status",None)
            # A new install starts before SSH confirms it and the hub activates
            # its token. systemd retries a first failure, but leaves a revoked
            # installation stopped after its first authenticated poll. Only 401
            # indicates token revocation; 403 (e.g. Cloudflare/WAF) backs off.
            if status == 401:${recoveryScript ? `
                if not authenticated and os.path.isfile(${JSON.stringify(recoveryScript)}):
                    subprocess.call(["systemd-run","--quiet","/bin/sh",${JSON.stringify(recoveryScript)}])` : ""}
                sys.exit(0 if authenticated else 1)
            time.sleep(30 if status in (403, 429) else 5)
    except AgentStop:
        shutdown()
`;
}
