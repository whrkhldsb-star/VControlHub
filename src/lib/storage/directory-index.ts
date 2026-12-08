import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

export type DirectoryIndexEntry = {
  id: string;
  relativePath: string;
  isDeleted: boolean;
  name: string;
  entryType: "FILE" | "DIRECTORY";
  mimeType: string | null;
  size: bigint | null;
  storageVersion: string | null;
  checksumSha256: string | null;
  updatedAt: Date;
  /** The storage root a hub delete was bound to; null for a live row and for a recycle-bin row nothing bound. */
  deletedAgentRoot: string | null;
};

/** Include tombstones, but never load descendants for a shallow directory sync. */
export async function* readDirectoryIndex(
  nodeId: string,
  relativeDirectory: string,
  client: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma,
  caseInsensitive = false,
) {
  const prefix = relativeDirectory ? `${relativeDirectory}/` : "";
  const matchPrefix = caseInsensitive && prefix ? prefix.toLowerCase() : prefix;
  const pathExpr = caseInsensitive && prefix ? Prisma.sql`lower("relativePath")` : Prisma.sql`"relativePath"`;
  let cursor: string | undefined;
  for (;;) {
    const rows: DirectoryIndexEntry[] = await client.$queryRaw(Prisma.sql`
      SELECT id, "relativePath", "isDeleted", name, "entryType", "mimeType", size, "updatedAt", "storageVersion", "checksumSha256", "deletedAgentRoot"
      FROM file_entries WHERE "storageNodeId" = ${nodeId}
        AND starts_with(${pathExpr}, ${matchPrefix})
        AND substring(${pathExpr} from length(${matchPrefix}::text) + 1) <> ''
        AND position('/' in substring(${pathExpr} from length(${matchPrefix}::text) + 1)) = 0
        ${cursor ? Prisma.sql`AND id > ${cursor}` : Prisma.empty}
      ORDER BY id ASC LIMIT 2000
    `);
    yield rows;
    if (rows.length < 2000) break;
    cursor = rows.at(-1)!.id;
  }
}
