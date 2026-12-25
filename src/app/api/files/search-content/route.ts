import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * File content search API.
 *
 * GET /api/files/search-content?q=keyword&nodeId=xxx&path=subdir
 *
 * Searches file *contents* across LOCAL and SFTP storage nodes.
 * Returns matching files with line snippets.
 */
import { NextRequest } from "next/server";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { searchFileContents } from "@/lib/files/content-search";
import { searchFileContentQuerySchema } from "@/lib/files/schema";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return withApiRoute(
    req,
    { permission: "storage:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.content.search.failed.c08d0718") },
    async ({ session }) => {
      const { q, nodeId, path: searchPath } = parseSearchParams(
        req,
        searchFileContentQuerySchema,
      );

      const response = await searchFileContents({
        query: q,
        nodeId,
        searchPath,
        session,
      });

      return jsonResponse(response);
    },
  );
}
