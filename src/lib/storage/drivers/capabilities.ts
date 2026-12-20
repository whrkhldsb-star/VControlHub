import { sftpStorageBinding } from "@/lib/ssh/sftp-binding";

/** Data only. Client components can import this module without loading the server registry. */
export type StorageDriverName = "LOCAL" | "SFTP" | "WEBDAV" | "AGENT";

export type StorageDriverCapabilities = Readonly<{
  driver: StorageDriverName;
  transport: "filesystem" | "ssh" | "command-agent" | "webdav" | "file-agent";
  serverBinding: "optional" | "ssh" | "none" | "file-share";
  supportsAgentTransport: boolean;
  supportsDirectAccess: boolean;
  downloadEndpoint: string;
  rootIdentity: "device-inode" | "canonical-path" | "endpoint-config" | "paired-root";
  /** These guarantees describe staged publication, not a raw backing write. */
  publication: "link-or-rename" | "sftp-rename" | "atomic-agent-write" | "conditional-move" | "agent-publish";
  conditionalReplacement: "verify-moved-object" | "stat-before-write" | "destination-etag" | "agent-version";
  conditionalRename: "verify-staged-version" | "source-etag" | "rename-identity";
  versionStrength: "object-identity" | "weak-stat" | "strong-etag-if-present" | "agent-version";
  streaming: "native" | "bounded-buffer" | "verified-chunks";
  recovery: "restore-held-object" | "rename-backup" | "cleanup-stage" | "resume-chunks";
  emptyDirectoryDelete: boolean;
}>;

/** Configured defaults. Only the server can select the effective SFTP transport from resolved credentials. */
export const storageDriverCapabilities = {
  LOCAL: {
    driver: "LOCAL",
    transport: "filesystem",
    serverBinding: "optional",
    supportsAgentTransport: false,
    supportsDirectAccess: false,
    downloadEndpoint: "/api/storage/local",
    rootIdentity: "device-inode",
    publication: "link-or-rename",
    conditionalReplacement: "verify-moved-object",
    conditionalRename: "verify-staged-version",
    versionStrength: "object-identity",
    streaming: "native",
    recovery: "restore-held-object",
    emptyDirectoryDelete: true,
  },
  SFTP: {
    ...sftpStorageBinding,
    transport: "ssh",
    supportsAgentTransport: true,
    supportsDirectAccess: true,
    downloadEndpoint: "/api/storage/sftp-download",
    rootIdentity: "canonical-path",
    publication: "sftp-rename",
    conditionalReplacement: "stat-before-write",
    conditionalRename: "verify-staged-version",
    versionStrength: "weak-stat",
    streaming: "native",
    recovery: "rename-backup",
    emptyDirectoryDelete: true,
  },
  WEBDAV: {
    driver: "WEBDAV",
    transport: "webdav",
    serverBinding: "none",
    supportsAgentTransport: false,
    supportsDirectAccess: false,
    downloadEndpoint: "/api/storage/webdav-download",
    rootIdentity: "endpoint-config",
    publication: "conditional-move",
    conditionalReplacement: "destination-etag",
    conditionalRename: "source-etag",
    versionStrength: "strong-etag-if-present",
    streaming: "native",
    recovery: "cleanup-stage",
    emptyDirectoryDelete: false,
  },
  AGENT: {
    driver: "AGENT",
    transport: "file-agent",
    serverBinding: "file-share",
    supportsAgentTransport: true,
    supportsDirectAccess: false,
    downloadEndpoint: "/api/storage/webdav-download",
    rootIdentity: "paired-root",
    publication: "agent-publish",
    conditionalReplacement: "agent-version",
    conditionalRename: "rename-identity",
    versionStrength: "agent-version",
    streaming: "verified-chunks",
    recovery: "resume-chunks",
    emptyDirectoryDelete: true,
  },
} as const satisfies Record<StorageDriverName, StorageDriverCapabilities>;

/** A Linux command Agent operates on SFTP paths. It has neither a paired file share nor a chunk journal. */
export const sftpAgentCapabilities = {
  ...storageDriverCapabilities.SFTP,
  transport: "command-agent",
  publication: "atomic-agent-write",
  streaming: "bounded-buffer",
  recovery: "cleanup-stage",
} as const satisfies StorageDriverCapabilities;

/**
 * The hub route that authorizes a download and hands it to the node's gateway, or to the relay. A listing marks
 * a file on a direct-access node with it, and the browser follows no other address for a direct download.
 */
export const DIRECT_ACCESS_ROUTE = "/api/storage/direct-access";

export function isStorageDriverName(value: string): value is StorageDriverName {
  return Object.hasOwn(storageDriverCapabilities, value);
}

/** Optional metadata for partial node projections and untrusted driver names. */
export function findStorageDriverCapabilities(driver: string | null | undefined) {
  return driver != null && isStorageDriverName(driver) ? storageDriverCapabilities[driver] : undefined;
}

export function usesLocalStorageRoot(driver: string): boolean {
  return findStorageDriverCapabilities(driver)?.transport === "filesystem";
}

export function usesFileShareBinding(driver: string): boolean {
  return findStorageDriverCapabilities(driver)?.serverBinding === "file-share";
}

/** Only paired file shares require Agent management. SSH paths can also use direct credentials. */
export function supportsStorageServerMode(driver: string, managementMode: string): boolean {
  return !usesFileShareBinding(driver) || managementMode === "AGENT";
}

/** Command Agents list SFTP paths, while paired shares and WebDAV expose versioned directory entries. */
export function storageDirectoryListing(driver: string) {
  const capabilities = findStorageDriverCapabilities(driver);
  if (capabilities?.transport === "filesystem") return "filesystem";
  if (capabilities?.serverBinding === "ssh") return "sftp";
  if (capabilities?.transport === "webdav" || capabilities?.transport === "file-agent") return "remote-client";
}

/** Keep database predicates on the same configured bindings as the corresponding operations. */
export const storageDriverNames = Object.values(storageDriverCapabilities).map(capabilities => capabilities.driver);
export const sshBoundDrivers = storageDriverNames.filter(driver => storageDriverCapabilities[driver].serverBinding === "ssh");
export const fileShareDrivers = storageDriverNames.filter(usesFileShareBinding);

/** Linked copies require a local inode or an SSH-backed path with a verifiable generation. */
export function supportsLinkedStorageCopy(driver: string | null | undefined): boolean {
  const capabilities = findStorageDriverCapabilities(driver);
  return capabilities?.transport === "filesystem" || capabilities?.serverBinding === "ssh";
}
