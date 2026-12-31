import { jsonResponse } from "@/lib/http/json-response";
import { getCommandRequestDetailForViewer } from "@/lib/command/service";
import { NotFoundError } from "@/lib/errors";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { commandRead } from "@/lib/operations/access";
import { commandReceipt } from "@/lib/command/receipt";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      ...commandRead,
      rateLimit: GENERAL_READ_LIMIT,
      errorStatus: 404,
      errorMessage: apiCopy("apiCopy.not.found.e3ebaa16"),
    },
    async ({ session }) => {
      const { id } = await params;
      const command = await getCommandRequestDetailForViewer(session, id);
      if (!command) {
        throw new NotFoundError(apiCopy("apiCopy.not.found.e3ebaa16"));
      }
      return jsonResponse({ command: { ...command, ...commandReceipt(command) } });
    },
  );
}
