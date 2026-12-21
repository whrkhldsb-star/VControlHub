import { z } from "zod";

import {
  buildPortableDeploymentPackage,
  createDeploymentExport,
} from "@/lib/deploy-export/service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

const deployExportPostSchema = z.object({
  domain: z.string().trim().optional(),
  appName: z.string().trim().optional(),
});

const deployExportQuerySchema = z.object({
  domain: z.string().trim().min(1).optional(),
});

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "deploy:export", rateLimit: GENERAL_READ_LIMIT, querySchema: deployExportQuerySchema }, async ({ query }) => {
    return jsonResponse(buildPortableDeploymentPackage({ domain: query.domain }));
  });
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { permission: "deploy:export", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: deployExportPostSchema },
    async ({ session, body: data }) => {
      return jsonResponse(
        {
          export: await createDeploymentExport({
            userId: session.userId,
            domain: data.domain,
            appName: data.appName,
          }),
        },
        { status: 201 },
      );
    },
  );
}
