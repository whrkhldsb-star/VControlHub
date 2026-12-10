import { BusinessError, ConflictError, ValidationError } from "@/lib/errors";
import { execRemoteCommand, type SshConnectionParams } from "./client";
import { t } from "@/lib/i18n/service-translations";
import { canonicalHostKeyFingerprint } from "./fingerprint";

export class SshHostKeyApprovalRequiredError extends BusinessError {
  readonly hostKeySha256: string;
  /** The saved pin the presented key no longer matches (absent on first contact). */
  readonly previousHostKeySha256: string | null;

  constructor(hostKeySha256: string, previousHostKeySha256?: string | null) {
    const previous = previousHostKeySha256 ?? null;
    super(
      previous
        ? t("backend.ssh.hostKeyReverifyRequired", { previous, fingerprint: hostKeySha256 })
        : t("backend.ssh.hostKeyApprovalRequired", { fingerprint: hostKeySha256 }),
      { hostKeySha256, ...(previous ? { previousHostKeySha256: previous } : {}) },
    );
    this.name = "SshHostKeyApprovalRequiredError";
    this.hostKeySha256 = hostKeySha256;
    this.previousHostKeySha256 = previous;
  }
}

export class SshHostKeyChangedError extends ConflictError {
  constructor(expected: string, actual: string) {
    super(
      t("backend.ssh.hostKeyChanged", { expected, actual }),
      { expected, actual },
    );
    this.name = "SshHostKeyChangedError";
  }
}

export type SshHostKeyProbeResult = {
  fingerprint: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
};


export async function probeSshHostKey(input: SshConnectionParams): Promise<SshHostKeyProbeResult> {
  let captured: string | null = null;
  try {
    const result = await execRemoteCommand({
      host: input.host,
      // Keep a customer host's DNS pin: dropping it let the probe dial whatever
      // the hostname resolves to after the create/update host check.
      ...(input.connectHost ? { connectHost: input.connectHost } : {}),
      ...(input.pinCustomerHost ? { pinCustomerHost: true } : {}),
      port: input.port,
      username: input.username,
      hostKeySha256: null,
      onHostKeySha256: (fingerprint) => {
        captured = canonicalHostKeyFingerprint(fingerprint);
      },
      rejectUnknownHostKeyAfterCapture: true,
      command: "printf vcontrolhub-ssh-host-key-probe",
      timeout: 15_000,
    });
    if (!captured) {
      throw new ValidationError(t("backend.ssh.failedToReadSshHostKeyFingerprintPlease"));
    }
    return { fingerprint: captured, ...result };
  } catch (error) {
    if (captured) {
      return {
        fingerprint: captured,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: null,
      };
    }
    throw error;
  }
}

/**
 * Decide which host fingerprint a profile may be saved or enabled with.
 *
 * A saved pin is no longer returned blindly: the host is asked for its key
 * first, and a key that differs from the pin raises
 * `SshHostKeyApprovalRequiredError` carrying both fingerprints. Returning the
 * stale pin instead made every later connection fail with "host key changed"
 * and left a reinstalled VPS with no way to be trusted again.
 *
 * An explicitly approved fingerprint replaces the pin. It is not trusted
 * here: the caller's connectivity check pins it, so an approval that does not
 * match what the host presents still fails closed.
 */
export async function requireApprovedSshHostKey(input: {
  ssh: SshConnectionParams;
  pinnedHostKeySha256?: string | null;
  approvedHostKeySha256?: string | null;
}): Promise<string | null> {
  const pinned = canonicalHostKeyFingerprint(input.pinnedHostKeySha256);
  const approved = canonicalHostKeyFingerprint(input.approvedHostKeySha256);
  if (approved) return approved;

  if (pinned) {
    let live: string;
    try {
      live = (await probeSshHostKey(input.ssh)).fingerprint;
    } catch {
      // Unreachable host: keep the pin, the caller's connectivity check reports the real failure.
      return pinned;
    }
    if (live === pinned) return pinned;
    throw new SshHostKeyApprovalRequiredError(live, pinned);
  }

  const probe = await probeSshHostKey(input.ssh);
  throw new SshHostKeyApprovalRequiredError(probe.fingerprint);
}

/** True when saving `next` would replace an existing, different pin. */
export function isHostKeyReplacement(previous?: string | null, next?: string | null): boolean {
  const before = canonicalHostKeyFingerprint(previous);
  const after = canonicalHostKeyFingerprint(next);
  return Boolean(before && after && before !== after);
}
