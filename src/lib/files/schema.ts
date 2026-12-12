/**
 * Files API zod request schemas.
 *
 * Per-route query/body validation schemas that were previously declared
 * inline in the files API routes. Centralising them in this module lets
 * the `scripts/tr-019-dto-audit.ts` boundary audit count these routes
 * as "boundary-imported" instead of "inline-zod" gaps, and lets the
 * `__tests__/schema.test.ts` unit tests exercise the schemas without
 * spinning up the API route handlers.
 *
 * Pure schemas — no runtime side effects, no Prisma, no DB.
 *
 * Naming convention: <verb><Resource>QuerySchema / <verb><Resource>BodySchema.
 * Tense follows the route's export (GET uses *QuerySchema, POST/PUT/PATCH
 * use *BodySchema, DELETE typically uses *QuerySchema).
 */
import { z } from "zod";

/**
 * GET /api/files/archive-list
 *
 * `driver` is what the page believes the node to be (defaults to LOCAL). The
 * route goes by the stored node's driver and answers a non-LOCAL node with a
 * 400 that says to download the archive instead.
 */
export const archiveListQuerySchema = z.object({
  // Required: handler always loads StorageNode by id; missing id is a 400, not a 404.
  nodeId: z.string().trim().min(1, "nodeId is required"),
  relativePath: z.string().optional(),
  // What the page believes the node is. The route decides by the node's own driver, so a WEBDAV or AGENT
  // value is not a validation failure: it used to answer with the raw enum error.
  driver: z.string().trim().max(32).default("LOCAL"),
  name: z.string().trim().min(1).default("archive"),
});

/**
 * GET /api/files/list
 *
 * `path` is optional — when omitted the browser root listing is returned.
 * `q` is an optional case-insensitive substring filter (handled by the
 * route after normalisation). `scope` toggles between "current" (one
 * directory) and "all" (recursively under the current path). `nodeId`
 * narrows the listing to a single storage node.
 */
export const listFilesQuerySchema = z.object({
  path: z.string().trim().min(1).max(4096).optional(),
  q: z.string().trim().max(200).optional(),
  scope: z.enum(["all", "current"]).default("current"),
  nodeId: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(100),
  sort: z.enum(["name", "size", "source", "updated"]).default("name"),
  direction: z.enum(["asc", "desc"]).default("asc"),
  sync: z.enum(["0", "1"]).default("1"),
});

export type ListFilesQuery = z.infer<typeof listFilesQuerySchema>;

/**
 * The address of the /files page, read leniently: a parameter that does not parse (a hand-edited or outdated
 * link — ?page=0, ?sort=newest, an empty ?path=) is dropped and the rest still applies; of one given twice the
 * first counts. The API keeps refusing such a request. A page that answers with its error screen instead of the
 * drive is another matter.
 */
export function readListFilesAddress(params: Record<string, string | string[] | undefined>): ListFilesQuery {
  const accepted: Record<string, string> = {};
  for (const [key, field] of Object.entries(listFilesQuerySchema.shape)) {
    const given = params[key];
    const value = Array.isArray(given) ? given[0] : given;
    if (value !== undefined && field.safeParse(value).success) accepted[key] = value;
  }
  return listFilesQuerySchema.parse(accepted);
}

/**
 * POST /api/files/compress
 *
 * Creates a local .tar.gz archive from selected file/folder paths under a
 * single storage node. The route resolves every path inside the node base and
 * feeds tar via a null-delimited file list, so names starting with '-' or
 * containing whitespace never become command-line flags.
 */
export const compressFilesBodySchema = z.object({
  storageNodeId: z.string().trim().min(1),
  relativePaths: z.array(z.string().trim().min(1)).min(1).max(200),
  outputName: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^/\\\0]+$/, "Archive name must not contain path separators"),
  targetDir: z.string().trim().optional(),
});

/**
 * PUT /api/files/editable/[id]
 *
 * `content` is capped at 512 KB — anything larger is rejected as "too
 * big for the in-browser editor". `expectedUpdatedAt` /
 * `expectedLastModifiedMs` are optimistic-concurrency tokens carried
 * by the editable preview client; both are optional + nullable because
 * the first save on a freshly opened draft has no prior timestamp.
 */
export const saveEditableFileBodySchema = z.object({
  content: z.string().max(512 * 1024, "File exceeds 512 KB, online editing is not supported"),
  expectedUpdatedAt: z.string().datetime().optional().nullable(),
  expectedLastModifiedMs: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .nullable(),
});

export const createFileVersionBodySchema = z.object({
  note: z.string().max(500).optional().nullable(),
});

export const searchFileContentQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  nodeId: z.string().trim().min(1).optional(),
  path: z.string().optional(),
});

export const cancelFileOperationSchema = z.object({ id: z.string().uuid() });

export const filePreferencesQuerySchema = z.object({
  mode: z.enum(["favorites", "recent", "tags", "entry"]).default("favorites"),
  tag: z.string().max(32).optional(),
  fileEntryId: z.string().max(128).optional(),
  cursor: z.string().max(128).optional(),
});

export const extractFilesBodySchema = z
  .object({
    storageNodeId: z.string().min(1).optional(),
    // Client archive preview posts nodeId (alias of storageNodeId)
    nodeId: z.string().min(1).optional(),
    serverId: z.string().min(1).optional(),
    remotePath: z.string().min(1).optional(),
    // Client archive preview posts relativePath (alias of remotePath)
    relativePath: z.string().min(1).optional(),
    targetDir: z.string().optional(),
    driver: z.string().optional(),
    name: z.string().optional(),
  })
  .refine((value) => value.storageNodeId || value.nodeId || value.serverId, {
    message: "Missing storageNodeId",
    path: ["storageNodeId"],
  })
  .refine((value) => value.remotePath || value.relativePath, {
    message: "Missing remotePath",
    path: ["remotePath"],
  });
