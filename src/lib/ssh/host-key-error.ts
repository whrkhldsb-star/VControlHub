const HOST_KEY_REJECTION = /host denied|host key verification|host verifier/i;

/**
 * Whether an ssh2 connection error means the host key verifier refused the server's key (an unpinned key
 * under enforced pinning, or a key that differs from the pin).
 *
 * ssh2 reports that as "Host denied (verification failed)", a handshake-level error raised after
 * `hostVerifier` returns false. The older wordings stay because other layers build errors of their own.
 */
export function isHostKeyRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return HOST_KEY_REJECTION.test(message);
}

// compat(remove by 2027-03-31): Older SSH clients and wrappers can drop ssh2's level.
const untaggedAuthFailures = new Set([
  "all configured authentication methods failed",
  "authentication failed",
  "no ssh key or password",
]);

export function isSshAuthenticationFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("level" in error) return error.level === "client-authentication";
  return untaggedAuthFailures.has(error.message.toLowerCase());
}

/** The groups a person is shown for a failed SSH connection: the ones transfers and sync explain. */
export type SshFailureKind = "timeout" | "unreachable" | "host_key" | "authentication";

/**
 * Which group a stored ssh2 or socket error message falls in. A stored message is all that is left of the error
 * (its level and code are gone). Null for any other text, which may already be a sentence for a person.
 */
export function sshFailureKind(message: string): SshFailureKind | null {
  if (/SSH handshake timed out|Timed out while waiting for handshake|\bETIMEDOUT\b/i.test(message)) return "timeout";
  if (HOST_KEY_REJECTION.test(message)) return "host_key";
  if (/all configured authentication methods failed|\bauthentication failed\b|no ssh key or password/i.test(message)) return "authentication";
  if (/\b(?:ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ENOTFOUND|EAI_AGAIN)\b/.test(message)) return "unreachable";
  return null;
}
