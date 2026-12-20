import type { TFn } from "@/lib/i18n/core";
import type { StorageMutationGuard } from "../mutation-lock";
import type { StorageSshCredentialNode } from "@/lib/ssh/sftp-credentials";
import type { StorageDriverCapabilities } from "./capabilities";

/** Backing operations also accept nodes without an index id. A paired file share requires one. */
export type StorageNodeWithCredentials = StorageSshCredentialNode & {
  id?: string;
  isDefault?: boolean;
  lastHealthyAt?: Date | null;
  driver: string;
  basePath: string;
  expectedRoot?: string;
  webdavConfigEncrypted?: string | null;
};

export type StorageFileNode = StorageNodeWithCredentials & {
  id: string;
  agentFileShare?: { rootIdentity: string | null } | null;
  password?: string | null;
  serverId?: string | null;
};

export type StoragePublication = {
  guard?: StorageMutationGuard;
  checksum?: string;
  /** Journal the intent after staging. Check guard ownership again after this await. */
  beforePublish?: () => Promise<void>;
  /** undefined selects the backend default, null requires absence, a string pins a revision. */
  expectedVersion?: string | null;
  onPublished?: (created: boolean) => void;
  onVersion?: (version: string | null) => void;
};

export type StorageStat = { size: number; lastModifiedMs: number; isDirectory: boolean };
export type StorageRange = { start: number; end: number };
export type StorageStream = {
  stream: NodeJS.ReadableStream;
  size: number | null;
  lastModifiedMs?: number;
  close(): void;
};
export type DeleteOptions = {
  isDirectory: boolean;
  emptyOnly?: boolean;
  expectedRoot?: string;
  version?: string;
};

/** Bound to one node and its effective transport. All object names are relative to that root. */
export interface StorageDriver {
  readonly capabilities: StorageDriverCapabilities;
  readonly healthTransport: "Agent" | "SFTP" | null;
  probe(translate: TFn): Promise<void>;
  mkdir(relativePath: string, allowExisting?: boolean): Promise<{ created: boolean; removeIfEmpty?: () => Promise<void> }>;
  stat(relativePath: string): Promise<StorageStat | null>;
  read(relativePath: string, maxBytes?: number): Promise<Buffer>;
  stream(relativePath: string, range?: StorageRange, signal?: AbortSignal): Promise<StorageStream>;
  /** Low-level backing write. Only publish() accepts an upload journal and a target version. */
  write(relativePath: string, content: string | Buffer, assertHeld?: () => void): Promise<{ byteSize: number }>;
  writeBuffer(relativePath: string, content: Buffer, assertHeld?: () => void): Promise<string>;
  publish(relativePath: string, sourcePath: string, upload?: StoragePublication): Promise<string>;
  copy(source: string, destination: string, overwrite: boolean, signal?: AbortSignal): Promise<{ size: number }>;
  delete(relativePath: string, options: DeleteOptions): Promise<void>;
  deleteFile(relativePath: string): Promise<string>;
  rename(source: string, destination: string, noReplace?: boolean): Promise<void>;
  /** Recovery must fail if a competing writer already occupies the destination. */
  move(source: string, destination: string): Promise<void>;
  renameIfVersion?(source: string, destination: string, version: string): Promise<void>;
  renameIdentity?(relativePath: string, version?: string): Promise<string>;
}
