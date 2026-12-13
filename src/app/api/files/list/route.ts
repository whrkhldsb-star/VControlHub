import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { listFilesQuerySchema } from "@/lib/files/schema";
import { getFilesListing } from "@/lib/files/listing-service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return withApiRoute(request,
    { permission:"storage:read",errorMessage:apiCopy("apiCopy.failed.to.fetch.file.list.b112fe9b") },
    async ({session}) => {
      const query = parseSearchParams(request,listFilesQuerySchema);
      const {listing} = await getFilesListing(session,query);
      return jsonResponse(listing);
    },
  );
}
