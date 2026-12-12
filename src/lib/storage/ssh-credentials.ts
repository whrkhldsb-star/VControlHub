import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";

/** The server fields a storage node's connection is resolved from (use with the node's own host/port/username/hostKeySha256). */
export const STORAGE_SSH_SERVER_SELECT = {
  id: true,
  teamId: true,
  origin: true,
  agentTokenHash: true,
  host: true,
  port: true,
  username: true,
  connectionType: true,
  managementMode: true,
  operatingSystem: true,
  password: true,
  hostKeySha256: true,
  sshKey: { select: SSH_KEY_CREDENTIAL_SELECT },
} as const;

export {
  resolveStorageSshCredentials,
  resolveStorageSshPort,
  usesWindowsOpenSsh,
  type ResolvedStorageSshCredentials,
  type StorageSshCredentialNode,
} from "@/lib/ssh/sftp-credentials";
