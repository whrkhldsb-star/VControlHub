import { isVideoRendition, storageDirectoryListing } from "@/lib/storage/client";
import {
  assertNotRecycled,
  assertStorageAccess,
  contentDownloadQuerySchema,
  createRemoteStorageClient,
  getStorageFileNode,
  normalizeStorageRelativePath,
  openRemoteRead,
  parseStorageRange,
  serveVideoQuality,
  storageAccessDeniedCopy,
  storageStreamResponse,
} from "@/lib/storage";
import { apiCopy } from "@/lib/i18n/api-copy";
import path from "node:path";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { guessContentType } from "@/lib/http/mime-types";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "storage:read", errorMessage: apiCopy("apiCopy.webdav.download.failed.06b49c4b") }, async ({ session }) => {
    const query = parseSearchParams(request, contentDownloadQuerySchema);
    if (!query.nodeId || !query.path) throw new ValidationError(apiCopy("apiCopy.nodeid.and.path.are.required.873193de"));
    const normalized = normalizeStorageRelativePath(query.path);
    if (!normalized.ok) throw new ValidationError(normalized.reason);
    const node = await getStorageFileNode(query.nodeId, session);
    if (!node || storageDirectoryListing(node.driver) !== "remote-client") throw new NotFoundError(apiCopy("apiCopy.webdav.node.not.found.ac1b2fce"));
    const access = await assertStorageAccess({ session, storageNodeId: node.id, relativePath: normalized.path, operation: "read" });
    if (!access.allowed) throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
    await assertNotRecycled(node.id, normalized.path);
    const client = createRemoteStorageClient(node);
    const needsSize = !query.download && isVideoRendition(new URL(request.url).searchParams.get("quality"));
    const entry = await client.stat(normalized.path, false, needsSize);
    if (!entry || entry.isDirectory) throw new NotFoundError(apiCopy("apiCopy.file.unavailable.b3b9efed"));
    return serveVideoQuality(request, async sourceRequest => {
      const range = parseStorageRange(sourceRequest.headers.get("range"), entry.size);
      if (range instanceof Response) return range;
      const { stream } = await openRemoteRead(client, normalized.path, entry, range.status === 206 ? range : undefined, sourceRequest.signal);
      return storageStreamResponse({
        stream, range, fileName: path.posix.basename(normalized.path), fileSize: entry.size,
        contentType: guessContentType(normalized.path), download: query.download,
      });
    });
  });
}
