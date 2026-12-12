import { getServerLocale } from "@/lib/i18n/translations";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { storageFileQuerySchema } from "@/lib/storage/schema";
import { downloadDirectoryArchive } from "@/lib/storage/archive-download";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(request, { permission: "storage:read" }, async ({ session }) => {
    const query = parseSearchParams(request, storageFileQuerySchema);
    return downloadDirectoryArchive(session, query, locale, request.signal);
  });
}
