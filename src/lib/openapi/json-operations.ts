import type { TokenOperation } from "./token-operation-policy";

/** These use streams, multipart or raw bytes, a download redirect, or a dedicated transport. */
const directOnly = new Set([
  "GET /api/audit/export",
  "GET /api/files/[id]/thumbnail",
  "GET /api/files/[id]/versions/[versionId]/download",
  "GET /api/images/[id]/file",
  "POST /api/images/upload",
  "PUT /api/images/upload/[id]/chunk",
  "GET /api/media/[id]/stream",
  "GET /api/media/[id]/thumbnail",
  "GET /api/servers/[id]/sftp/download",
  "POST /api/servers/[id]/sftp/upload",
  "GET /api/servers/[id]/vps-backup/records/[recordId]/download",
  "GET /api/storage/archive-download",
  "GET /api/storage/direct-access",
  "GET /api/storage/local",
  "POST /api/storage/local",
  "GET /api/storage/sftp-download",
  "GET /api/storage/webdav-download",
]);

/** Used at build time for lazy handlers and at request time for the list shown to a token. */
export function supportsJsonCall({ method, path }: TokenOperation): boolean {
  return ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) &&
    path !== "/api/mcp" && !path.includes("...") && !directOnly.has(method + " " + path);
}
