/**
 * Cross-platform path / endpoint defaults.
 *
 * Production historically ran on Debian/Ubuntu, so several defaults were
 * hard-coded POSIX paths (`/tmp/...`, `/var/lib/...`, `/var/run/docker.sock`).
 * The helpers below keep the POSIX values byte-identical on Linux while
 * resolving native Windows equivalents, so existing Linux deployments are
 * unaffected.
 */
import { access, constants } from "node:fs/promises";
import type os from "node:os";
import path from "node:path";

export const IS_WINDOWS = process.platform === "win32";

// Next's file tracer evaluates direct os calls and can glob the build user's
// entire profile when the checkout and the profile are on different drives.
function runtimeOs(): typeof os {
  return process.getBuiltinModule("node:os");
}

export function runtimeTempRoot(): string {
  return runtimeOs().tmpdir();
}

/**
 * A path on the host, named where Next's file tracer does not follow it. The tracer takes an absolute path it can
 * work out for a part of the program, and a directory, or one with something unknown behind it, for everything in it:
 * `readdirSync("/proc")` and `"/opt/" + name` had every file there listed and kept in memory during a build.
 */
export function hostPath(file: string): string {
  return file;
}

/**
 * Null device used for OpenSSH `UserKnownHostsFile=` and similar sink paths.
 * Windows OpenSSH resolves the DOS device name `NUL`; POSIX uses /dev/null.
 */
export const NULL_DEVICE = IS_WINDOWS ? "NUL" : "/dev/null";

/**
 * Resolve an executable without spawning a shell.
 *
 * Bare names are searched across PATH with the platform executable
 * extensions (`.exe`/`.com` on Windows). Absolute/relative candidates are
 * checked as-is. Returns the first existing hit, or null when nothing
 * resolves. Heavier needs (extra search roots, `.bat`/`.cmd`) belong to the
 * standalone `scripts/lib/backup-common.mjs` runner, not app code.
 */
export async function findExecutable(command: string): Promise<string | null> {
  if (command.includes("/") || command.includes("\\")) {
    return (await pathExists(command)) ? command : null;
  }
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = IS_WINDOWS ? [command, `${command}.exe`, `${command}.com`] : [command];
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      if (await pathExists(full)) return full;
    }
  }
  return null;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the platform live instead of the IS_WINDOWS const. Use this in
 * collectors/loops that tests stub via `vi.spyOn(process, "platform", "get")`
 * — the const is frozen at module load and cannot see such stubs.
 */
export function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * Hub-local temp root for scratch directories. POSIX keeps the historical
 * `/tmp` layout; Windows resolves a leading `/` against the current drive,
 * so the per-user temp directory is used instead.
 */
export function tempRoot(): string {
  return IS_WINDOWS ? runtimeTempRoot() : "/tmp";
}

/**
 * Local aria2 relay scratch directory: a relay download lands here before it
 * is uploaded to the target server over SFTP.
 *
 * When ARIA2_RPC_DIR is configured (every installer-made setup) the scratch directory lives under
 * it, shared by the daemon and the app. Without it POSIX keeps the historical `/tmp` path (one
 * process tree, one /tmp). Windows cannot use that literally —
 * both Node and aria2c resolve a leading `/` against the current drive
 * (`E:\tmp\...`), which drifts with whatever drive the process happens to
 * start from — so the per-user temp directory is used instead.
 */
export function relayTempDir(taskId: string): string {
  // The aria2 daemon and the worker/web processes are separate systemd units, each with
  // its own PrivateTmp: a download written under /tmp by one is invisible to the others
  // (the relay then reported "file not found" and the bytes stayed in aria2's private
  // /tmp). The daemon's own state directory is the one place all of them can reach.
  const shared = process.env.ARIA2_RPC_DIR?.trim();
  if (shared) return path.join(shared, "relay", `app-relay-${taskId}`);
  return isWindows()
    ? path.join(runtimeTempRoot(), `app-relay-${taskId}`)
    : `/tmp/app-relay-${taskId}`;
}

/**
 * Root for app-managed state blobs when no env override is configured.
 * POSIX keeps `/var/lib/vcontrolhub`; Windows uses the machine-wide Program
 * Data directory (callers create it on demand).
 */
export function defaultDataRoot(): string {
  return isWindows()
    ? path.join(
        process.env.PROGRAMDATA ?? process.env.ALLUSERSPROFILE ?? "C:\\ProgramData",
        "VControlHub",
      )
    : "/var/lib/vcontrolhub";
}

export type DockerEngineEndpoint =
  | { kind: "socket"; socketPath: string }
  | { kind: "tcp"; host: string; port: number };

/**
 * Docker Engine endpoint for the hub-host scope.
 *
 * - POSIX default: the historical `/var/run/docker.sock` unix socket.
 * - Windows default: Docker Desktop's named pipe. Node's `http.request`
 *   accepts named pipes through `socketPath` on Windows.
 * - `DOCKER_HOST` wins when set, so rootless / remote / TCP daemons work on
 *   any platform (`unix://`, `npipe://`, `tcp://`).
 */
export function dockerEngineEndpoint(): DockerEngineEndpoint {
  const dockerHost = process.env.DOCKER_HOST?.trim();
  if (dockerHost) {
    if (dockerHost.startsWith("unix:")) {
      return { kind: "socket", socketPath: dockerHost.slice("unix://".length) };
    }
    if (dockerHost.startsWith("npipe:")) {
      // npipe:////./pipe/docker_engine → \\.\pipe\docker_engine
      const raw = dockerHost.slice("npipe://".length);
      return { kind: "socket", socketPath: raw.replace(/\//g, "\\") };
    }
    if (dockerHost.startsWith("tcp:")) {
      try {
        const url = new URL(dockerHost);
        return {
          kind: "tcp",
          host: url.hostname || "127.0.0.1",
          port: url.port ? Number(url.port) : 2375,
        };
      } catch {
        // Malformed DOCKER_HOST — fall through to the platform default.
      }
    }
  }
  return isWindows()
    ? { kind: "socket", socketPath: "\\\\.\\pipe\\docker_engine" }
    : { kind: "socket", socketPath: "/var/run/docker.sock" };
}

/** Socket path only (display metadata / scope descriptors). */
export function dockerEngineSocketPath(): string {
  const endpoint = dockerEngineEndpoint();
  if (endpoint.kind === "socket") return endpoint.socketPath;
  return `tcp://${endpoint.host}:${endpoint.port}`;
}

/**
 * Host-side bind for templates that mount the control-plane Docker socket.
 * Templates declare the POSIX literal (`/var/run/docker.sock`); Docker
 * Desktop on Windows cannot mount it and needs the named pipe instead. The
 * container side stays POSIX either way.
 */
export function hubHostDockerSocketMount(): string {
  const endpoint = dockerEngineEndpoint();
  if (endpoint.kind !== "socket") throw new Error("A TCP Docker endpoint cannot be bind-mounted as a local socket");
  return endpoint.socketPath;
}
