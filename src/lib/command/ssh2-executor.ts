/**
 * ssh2 in-process command executor (Windows password-auth transport).
 *
 * Windows ships OpenSSH (`ssh.exe`) but no `sshpass`, so password
 * authentication cannot ride the local-binary path there. This executor
 * reproduces `runSshCommandProcess` semantics (bounded output, timeout code
 * 124, cancel code 130, host-key pinning) over the bundled ssh2 client, so
 * callers cannot tell which transport ran.
 */
import { Client } from "ssh2";

import { createLogger } from "@/lib/logging";
import { createVerifiedSshConfig } from "@/lib/ssh/client";
import { SshHostKeyChangedError } from "@/lib/ssh/host-key";
import { isHostKeyRejection } from "@/lib/ssh/host-key-error";

import { readLiveOutput, type OutputListener } from "./live-output";
import { PLATFORM_NOTICE } from "./platform-notices";
import {
  BoundedOutputCollector,
  consumeCommandTargetCancellation,
  registerCancellableTarget,
  unregisterCancellableTarget,
  type SshExecutionResult,
} from "./ssh-executor";

const logger = createLogger("ssh2-executor");

export type Ssh2ExecutionInput = {
  beforeDispatch?: () => Promise<void>;
  host: string;
  port: number;
  username: string;
  password: string;
  command: string;
  targetId?: string;
  signal?: AbortSignal;
  hostKeySha256?: string | null;
  runtimeConfig: { executionTimeoutMs: number; outputLimitBytes: number };
  onOutput?: OutputListener;
};

/**
 * Closing the SSH connection does not stop the command on the server (no terminal: sshd only closes the pipes), so a
 * cancelled or timed-out command is of unknown outcome; a playbook must not run it again beside the one still going.
 */
const STOPPED_LOCALLY_NOTICE = `\n${PLATFORM_NOTICE.mayStillRun}`;

function mapConnectError(error: unknown): Error {
  if (isHostKeyRejection(error)) {
    return new SshHostKeyChangedError("pinned host key", "mismatched host key presented");
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** True when the interactive challenge is exactly one hidden password prompt. */
function isSinglePasswordPrompt(
  name: string | undefined,
  prompts: Array<{ prompt?: string; echo?: boolean }> | undefined,
): boolean {
  if (!Array.isArray(prompts) || prompts.length !== 1) return false;
  const prompt = prompts[0];
  if (!prompt || prompt.echo !== false) return false;
  return /password|passwd|passphrase/i.test(`${name ?? ""} ${prompt.prompt ?? ""}`.trim());
}

export function runSsh2Command(input: Ssh2ExecutionInput): Promise<SshExecutionResult> {
  if (input.signal?.aborted) return Promise.resolve({ stdout: "", stderr: PLATFORM_NOTICE.cancelledBeforeDispatch, exitCode: 130, cancelled: true });
  const { host, port, username, password, command, targetId, hostKeySha256 } = input;
  const timeoutMs = input.runtimeConfig.executionTimeoutMs;
  const outputLimitBytes = input.runtimeConfig.outputLimitBytes;

  return new Promise<SshExecutionResult>((resolve, reject) => {
    const config = createVerifiedSshConfig({
      host,
      port,
      username,
      password,
      hostKeySha256: hostKeySha256 ?? null,
      // Defense in depth: dispatch refuses unpinned targets before reaching
      // here, but a future caller must not silently fall back to TOFU.
      enforceHostKeyPin: true,
    });
    // Mirror the sshpass argv: password first, then keyboard-interactive.
    config.tryKeyboard = true;

    const client = new Client();
    let settled = false;
    let dispatched = false;
    let reportedCode: number | undefined;
    let timedOut = false;
    const stdoutCollector = new BoundedOutputCollector(outputLimitBytes);
    const stderrCollector = new BoundedOutputCollector(outputLimitBytes);

    const finish = (result: SshExecutionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", cancelExecution);
      unregisterCancellableTarget(targetId, cancelExecution);
      try {
        client.end();
      } catch {
        // Already closing — nothing to do.
      }
      resolve(result);
    };

    const connectionLost = (message: string) => {
      if (settled) return;
      stderrCollector.push(message);
      const unknown = dispatched && reportedCode === undefined;
      finish({
        stdout: stdoutCollector.finish(),
        stderr: stderrCollector.finish() + (unknown ? STOPPED_LOCALLY_NOTICE : ""),
        exitCode: reportedCode ?? 255,
        ...(unknown ? { outcomeUnknown: true } : {}),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stderrCollector.push(`\n${PLATFORM_NOTICE.timedOut(timeoutMs)}`);
      cancelExecution();
    }, timeoutMs);

    const cancelExecution = (): boolean => {
      if (settled) return false;
      try {
        client.end();
      } catch {
        // Best-effort teardown.
      }
      const marked = targetId ? consumeCommandTargetCancellation(targetId) : false;
      const cancelled = input.signal?.aborted || marked;
      if (cancelled) {
        stderrCollector.push(`\n${PLATFORM_NOTICE.cancelled}`);
        if (dispatched) stderrCollector.push(STOPPED_LOCALLY_NOTICE);
        finish({
          stdout: stdoutCollector.finish(),
          stderr: stderrCollector.finish(),
          exitCode: 130,
          timedOut,
          cancelled: true,
          outcomeUnknown: dispatched,
        });
      } else if (timedOut) {
        if (dispatched) stderrCollector.push(STOPPED_LOCALLY_NOTICE);
        finish({
          stdout: stdoutCollector.finish(),
          stderr: stderrCollector.finish(),
          exitCode: 124,
          timedOut: true,
          outcomeUnknown: dispatched,
        });
      } else {
        // External cancel (not via markCommandTargetCancelled): terminate like SIGKILL.
        if (dispatched) stderrCollector.push(STOPPED_LOCALLY_NOTICE);
        finish({
          stdout: stdoutCollector.finish(),
          stderr: stderrCollector.finish(),
          exitCode: 137,
          cancelled: true,
          outcomeUnknown: dispatched,
        });
      }
      return true;
    };

    registerCancellableTarget(targetId, cancelExecution);
    input.signal?.addEventListener("abort", cancelExecution, { once: true });

    client.on("keyboard-interactive", (name: string, _instr: string, _lang: string, prompts: Array<{ prompt?: string; echo?: boolean }>, finishAnswers: (answers: string[]) => void) => {
      // Only answer with the stored password when the server asks for exactly
      // that: one hidden prompt whose name/text is password-like. Any other
      // challenge (MFA/OTP/custom prompts) gets empty answers — replying with
      // the password would leak the credential to a non-password prompt.
      if (isSinglePasswordPrompt(name, prompts)) {
        finishAnswers([password]);
        return;
      }
      logger.warn("keyboard-interactive challenge was not a single password prompt; sent empty answers", {
        host,
        username,
        promptCount: Array.isArray(prompts) ? prompts.length : 0,
        challengeName: name ?? "",
      });
      finishAnswers((prompts ?? []).map(() => ""));
    });
    client.on("ready", async () => {
      if (input.beforeDispatch && !settled) {
        try { await input.beforeDispatch(); } catch (error) { connectionLost(error instanceof Error ? error.message : String(error)); return; }
      }
      if (settled) return;
      dispatched = true;
      client.exec(command, (error, stream) => {
        if (error) {
          // The reason is the only thing a person gets to read about a command that never started.
          connectionLost(error.message);
          return;
        }
        const live = () => readLiveOutput(stdoutCollector, stderrCollector);
        stream.on("data", (chunk: Buffer) => {
          stdoutCollector.push(chunk);
          input.onOutput?.(live);
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          stderrCollector.push(chunk);
          input.onOutput?.(live);
        });
        stream.on("exit", (code: number | null) => { if (typeof code === "number") reportedCode = code; });
        stream.on("close", (code: number | null) => {
          const cancelled = targetId ? consumeCommandTargetCancellation(targetId) : false;
          if (cancelled) {
            stderrCollector.push(`\n${PLATFORM_NOTICE.cancelled}`);
          }
          const remoteCode = typeof code === "number" ? code : reportedCode;
          const unknown = cancelled || timedOut || remoteCode === undefined;
          const exitCode = cancelled ? 130 : timedOut ? 124 : (remoteCode ?? 255);
          if (unknown) stderrCollector.push(STOPPED_LOCALLY_NOTICE);
          finish({
            stdout: stdoutCollector.finish(),
            stderr: stderrCollector.finish(),
            exitCode,
            timedOut,
            cancelled,
            ...(unknown ? { outcomeUnknown: true } : {}),
          });
        });
        stream.on("error", (error: Error) => connectionLost(error.message));
      });
    });
    client.on("close", () => connectionLost(PLATFORM_NOTICE.connectionClosed));
    client.on("error", (error) => {
      if (dispatched) return connectionLost(error.message);
      if (settled) return;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", cancelExecution);
      settled = true;
      unregisterCancellableTarget(targetId, cancelExecution);
      reject(mapConnectError(error));
    });
    client.connect(config);
  });
}
