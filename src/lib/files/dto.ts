import type { JsonInteger } from "@/lib/format/bigint-json";

/**
 * Files DTO boundary: the wire shapes of the file tree that the file-listing API emits
 * (`listing-service.ts`) and the files browser reads. Pure types, safe to import from a client bundle:
 * no runtime code, no Prisma, no DB.
 */

/**
 * Recursive serialized tree node, emitted by the `/api/files/list` route and
 * read by the files browser SPA. It is safe to ship to the client because every
 * field is JSON-friendly (no `Map`, no `Date`).
 */
export type SerializedTreeNodeDto = {
  name: string;
  displayName?: string;
  path: string;
  entryId: string | null;
  storageNodeId: string | null;
  relativePath: string | null;
  fileCount: JsonInteger;
  folderCount: JsonInteger;
  sourceKeys: string[];
  sourceValues: string[];
  children: SerializedTreeNodeDto[];
};

/**
 * Single folder summary — the leaf shape used by the files-browser sidebar. Same wire rules as
 * `SerializedTreeNodeDto` minus the `children` array.
 */
export type SerializedTreeFolderDto = {
  name: string;
  displayName?: string;
  path: string;
  entryId: string | null;
  storageNodeId: string | null;
  relativePath: string | null;
  fileCount: JsonInteger;
  folderCount: JsonInteger;
  sourceKeys: string[];
  sourceValues: string[];
};
