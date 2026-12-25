import type { ConnectConfig } from "ssh2";
import type { Locale } from "@/lib/i18n/core";
import { t } from "@/lib/i18n/service-translations";
import { isHostKeyRejection, isSshAuthenticationFailure } from "@/lib/ssh/host-key-error";
import { recordShellOutput } from "./replay";
import {
  auditTerminal,
  auditTerminalFailure,
  endShellSession,
  resetShellIdle,
  type ShellAttachment,
  type ShellSession,
} from "./shells";

/**
 * Translate a terminal handshake failure for the browser. Host-key
 * verification failures (an unpinned or changed host key rejected by the
 * enforced pin) get an actionable message that tells the operator to pin the
 * fingerprint first; anything else keeps the raw ssh2 detail.
 */
export function describeTerminalSshError(err: Error, hostKey?: { pinned?: string | null; presented?: string | null }, locale?: Locale): string {
  const say = (key: string, vars?: Record<string, string | number>) => (locale ? t(key, locale, vars) : t(key, vars));
  if (isHostKeyRejection(err)) {
    // A pinned key that differs is something else than one never pinned: the host was reinstalled, or
    // someone is in the middle.
    if (hostKey?.pinned && hostKey.presented) {
      return say("backend.ssh.hostKeyChanged", { expected: hostKey.pinned, actual: hostKey.presented });
    }
    return say("backend.ssh.hostKeyNotPinned");
  }
  return say("backend.sshTerminal.connectionError", { message: err.message });
}

/** The browser waits for user action on key or credential failures and retries network errors. */
export function isPermanentTerminalSshError(err: Error): boolean {
  return isHostKeyRejection(err) || isSshAuthenticationFailure(err);
}

/** Output goes to the history (resumable shells) and to the attached browser. */
function deliverShellOutput(session: ShellSession, data: Buffer) {
  resetShellIdle(session);
  recordShellOutput(session, data);
  session.attachment?.sendOutput(data);
}

export type TerminalSshTarget = {
  hostKeySha256: string | null;
  buildConfig: (onHostKeySha256: (fingerprint: string) => void) => ConnectConfig;
};

/** Bind the SSH client once. The first attachment dials after its final authorization check. */
export function prepareShellConnection(
  shell: ShellSession,
  attachment: ShellAttachment,
  target: TerminalSshTarget,
  announceShell: (offset: number, replayTruncated: boolean) => void,
) {
  const { ws, locale } = attachment;
  // The fingerprint the server presented, when it was refused: the pin may be missing or may differ.
  let presentedHostKey: string | null = null;
  shell.sshClient.on("ready", () => {
    shell.sshClient.shell({ term: "xterm-256color", ...(shell.window ?? {}) }, (err, stream) => {
      if (err) {
        shell.attachment?.fail(t("backend.sshTerminal.shellCreationFailed", shell.attachment.locale, { message: err.message }));
        auditTerminalFailure(shell, err.message);
        endShellSession(shell);
        return;
      }
      if (shell.ended) {
        try { stream.close(); } catch { /* best-effort */ }
        return;
      }
      shell.stream = stream;
      void auditTerminal(shell, "connected").catch(() => undefined);
      // A resize may have arrived while the shell request was in flight.
      if (shell.window) stream.setWindow(shell.window.rows, shell.window.cols, 0, 0);
      if (shell.attachment?.ws === ws) announceShell(shell.outputEnd, false);
      resetShellIdle(shell);
      stream.on("data", (data: Buffer) => deliverShellOutput(shell, data));
      stream.stderr?.on("data", (data: Buffer) => deliverShellOutput(shell, data));
      // `exit` arrives before `close` when the shell itself ended
      // (exit, logout, killed): that end is deliberate.
      stream.on("exit", (code: unknown, signal: unknown) => {
        shell.exit = {
          code: typeof code === "number" ? code : null,
          signal: typeof signal === "string" ? signal : null,
        };
      });
      stream.on("close", () => {
        const exit = shell.exit;
        if (!exit) endShellSession(shell, { key: "backend.sshTerminal.connectionClosed" }, "lost");
        else if (exit.code !== null) endShellSession(shell, { key: "backend.sshTerminal.shellExited", vars: { code: exit.code } }, "exit");
        else endShellSession(shell, { key: "backend.sshTerminal.shellKilled", vars: { signal: exit.signal ?? "?" } }, "exit");
      });
    });
  });
  shell.sshClient.on("error", (err) => {
    const hostKey = { pinned: target.hostKeySha256, presented: presentedHostKey };
    shell.attachment?.fail(describeTerminalSshError(err, hostKey, shell.attachment.locale), { fatal: isPermanentTerminalSshError(err) });
    // The audit log is read by everyone: in the platform's language.
    auditTerminalFailure(shell, describeTerminalSshError(err, hostKey));
    endShellSession(shell);
  });
  // The SSH connection itself went away (server restart, network): the
  // browser retries, which opens a new shell once the server is back.
  shell.sshClient.on("end", () => endShellSession(shell, { key: "backend.sshTerminal.connectionLost" }, "lost"));
  shell.sshClient.on("close", () => endShellSession(shell, { key: "backend.sshTerminal.connectionLost" }, "lost"));

  return () => {
    try {
      const sshConfig = target.buildConfig(fingerprint => { presentedHostKey = fingerprint; });
      shell.sshClient.connect(sshConfig);
    } catch (error) {
      // ssh2 throws, rather than emitting 'error', for a private key it cannot parse. Uncaught, this left the
      // browser on "connecting" for ever with nothing logged or audited.
      const failure = error instanceof Error ? error : new Error(String(error));
      shell.attachment?.fail(describeTerminalSshError(failure, undefined, locale), { fatal: true });
      auditTerminalFailure(shell, describeTerminalSshError(failure));
      endShellSession(shell);
    }
  };
}
