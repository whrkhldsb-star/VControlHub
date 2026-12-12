import { getApiSession } from "@/lib/auth/api-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { hasBearerAuthorization, verifyBearerToken } from "@/lib/auth/bearer-token";
import { withApiRoute } from "@/lib/auth/api-guard";
import { serveImageFile } from "@/lib/image-bed/serve-file";

export const dynamic = "force-dynamic";

async function privateImageAccess(request: Request) {
  const bearerRequested = hasBearerAuthorization(request);
  const tokenAuth = bearerRequested
    ? await verifyBearerToken(request, "image:read")
    : null;
  const session = tokenAuth?.session ??
    (bearerRequested ? null : await getApiSession());
  if (!session || session.mustChangePassword || !sessionHasPermission(session, "image:read")) return null;
  const canManageImages = sessionHasPermission(session, "media:manage") || sessionHasPermission(session, "team:manage");
  return { session, canManageImages };
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(request, {}, async () => {
    return serveImageFile(request, (await params).id, () => privateImageAccess(request));
  });
}
