import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { apiCopy } from "@/lib/i18n/api-copy";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { createUserSchema, updateUserSchema } from "@/lib/user/schema";
import { createUser, listUsers, updateUser, usersListQuerySchema } from "@/lib/user/service";

export const dynamic = "force-dynamic";

/** GET: administrators list every account; customer accounts their colleagues. */
export async function GET(request: Request) {
  return withApiRoute(request, { permission: "user:read" }, async ({ session }) => {
    return NextResponse.json(await listUsers(session, parseSearchParams(request, usersListQuerySchema)));
  });
}

/** POST: create a platform administrator or a customer account. */
export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createUserSchema,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.create.user.2426e88a"),
    },
    async ({ session, body }) => NextResponse.json(await createUser(session, body)),
  );
}

/** PATCH: Update user (status, password reset, two-factor reset, sign-in unlock, display name) */
export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: updateUserSchema,
      errorMessage: apiCopy("apiCopy.failed.to.update.user.237db3c5"),
    },
    async ({ session, body }) => NextResponse.json(await updateUser(session, body)),
  );
}
