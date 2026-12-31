import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { diagnosisRead } from "@/lib/operations/access";
import { diagnosisInput } from "@/lib/operations/inputs";
import { getServerDiagnosis } from "@/lib/server/diagnosis";

const querySchema = z.object({ hours: z.preprocess(value => value === undefined ? undefined : Number(value), diagnosisInput.shape.hours) });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(request, {
    ...diagnosisRead, rateLimit: GENERAL_READ_LIMIT, querySchema,
  }, async ({ session, query }) => {
    const { id } = await params;
    return jsonResponse(await getServerDiagnosis(session, id, query.hours));
  });
}
