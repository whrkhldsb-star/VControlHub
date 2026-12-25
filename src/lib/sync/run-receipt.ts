import { config } from "@/lib/config/env";
import { decrypt, encrypt, openStoredSecret, resealStoredSecret } from "@/lib/crypto/service";
import { resealStoredServerPassword } from "@/lib/ssh/ssh-key-crypto";
import type { buildSshParamsFromServer } from "@/lib/ssh/client";
import { z } from "zod";

type CleanupEndpoint = Parameters<typeof buildSshParamsFromServer>[0] & {
  sshKey: Parameters<typeof buildSshParamsFromServer>[1];
};

export type SyncRunScope = {
  sourceServerId: string; targetServerId: string; sourcePath: string; targetPath: string;
};

export type SyncRunReceipt = {
  scope: SyncRunScope;
  cleanup?: CleanupEndpoint[];
  error?: string;
  result?: string;
};

export const SYNC_RECEIPT_PREFIX = "sync-run-v1:";
const envelope = z.object({
  scope: z.object({ sourceServerId: z.string(), sourcePath: z.string(), targetServerId: z.string(), targetPath: z.string() }),
  error: z.string().optional(), result: z.string().optional(), cleanup: z.string().optional(),
});

/** A cleanup snapshot can outlive both the credentials it copied and the key that sealed them. */
function resealCleanup(endpoints: CleanupEndpoint[]) {
  if (!config.crypto.encryptionKeyPrevious) return endpoints;
  return endpoints.map(endpoint => {
    const key = endpoint.sshKey;
    return {
      ...endpoint,
      password: endpoint.password && resealStoredServerPassword(endpoint.password),
      sshKey: key && {
        ...key,
        privateKey: key.privateKey && resealStoredSecret(key.privateKey),
        passphrase: key.passphrase && resealStoredSecret(key.passphrase),
      },
    };
  });
}

export function encodeSyncRun(receipt: SyncRunReceipt) {
  const { cleanup, ...history } = receipt;
  return SYNC_RECEIPT_PREFIX + JSON.stringify({ ...history, ...(cleanup && { cleanup: encrypt(JSON.stringify(resealCleanup(cleanup))) }) });
}

/** An interruption can leave a current outer seal around an older endpoint. Check both layers. */
export function resealSyncRun(value: string): string {
  const receipt = JSON.parse(value.slice(SYNC_RECEIPT_PREFIX.length)) as Record<string, unknown>;
  const { cleanup } = envelope.parse(receipt);
  if (cleanup === undefined) return value;
  const opened = openStoredSecret(cleanup);
  const endpoints = JSON.parse(opened.plaintext) as CleanupEndpoint[];
  const current = JSON.stringify(resealCleanup(endpoints));
  if (!opened.previous && current === JSON.stringify(endpoints)) return value;
  return SYNC_RECEIPT_PREFIX + JSON.stringify({ ...receipt, cleanup: encrypt(current) });
}

export function readSyncRun(value?: string | null, forCleanup = false): SyncRunReceipt | null {
  if (!value?.startsWith(SYNC_RECEIPT_PREFIX)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value.slice(SYNC_RECEIPT_PREFIX.length)); } catch { return null; }
  const receipt = envelope.safeParse(parsed);
  if (!receipt.success) return null;
  const { cleanup, ...history } = receipt.data;
  return forCleanup && cleanup ? { ...history, cleanup: JSON.parse(decrypt(cleanup)) as CleanupEndpoint[] } : history;
}

/** Freeze only the connection fields used by the cleanup transport. */
export function cleanupEndpoint(server: CleanupEndpoint): CleanupEndpoint {
  const { id, teamId, origin, managementMode, operatingSystem, agentTokenHash, host, port, username, connectionType, sshKeyId, hostKeySha256, password, sshKey } = server;
  return { id, teamId, origin, managementMode, operatingSystem, agentTokenHash, host, port, username, connectionType, sshKeyId, hostKeySha256, password,
    sshKey: sshKey && { teamId: sshKey.teamId, privateKey: sshKey.privateKey, passphrase: sshKey.passphrase } };
}
