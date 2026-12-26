import type { SessionPayload } from "@/lib/auth/session";
import type { Locale } from "@/lib/i18n/translations";
import { contentDownloadQuerySchema, downloadLocalFile } from "@/lib/storage";
import { parseSearchParams } from "@/lib/http/parse-search-params";

export async function handleLocalStorageGet(
  request: Request,
  session: SessionPayload,
  locale: Locale,
) {
  const query = parseSearchParams(request, contentDownloadQuerySchema);
  return downloadLocalFile(session, query, request.headers.get("range"), locale);
}
