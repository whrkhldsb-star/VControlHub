import { WINDOWS_ROOT_PROTOCOL } from "@/lib/server/windows-direct-gateway";
import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { UPLOAD_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import {
  directAccessDownloadQuerySchema,
  directAccessInputSchema,
} from "@/lib/storage/schema";
import { DIRECT_GATEWAY_LINUX_FILE_PROTOCOL } from "@/lib/server/direct-gateway";
import { DIRECT_GATEWAY_KEY_PER_SERVER, DIRECT_GATEWAY_KEY_WINDOWS, directGatewaySigningKey } from "@/lib/server/direct-gateway-key";
import { isServerStorageEndpoint } from "@/lib/server/storage-endpoint";
import { resolveDirectAccessPayload } from "@/lib/storage/direct-download";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const gatewayPolicy = {
  windowsProtocol: WINDOWS_ROOT_PROTOCOL,
  linuxProtocol: DIRECT_GATEWAY_LINUX_FILE_PROTOCOL,
  windowsKeyVersion: DIRECT_GATEWAY_KEY_WINDOWS,
  perServerKeyVersion: DIRECT_GATEWAY_KEY_PER_SERVER,
  matchesEndpoint: isServerStorageEndpoint,
  signingKey: directGatewaySigningKey,
};

function forceAttachmentFallbackUrl(fallback: string) {
  return `${fallback}${fallback.includes("?") ? "&" : "?"}download=1`;
}

function redirectToDirectAccessLocation(location: string, requestUrl: string) {
  const response = NextResponse.redirect(new URL(location, requestUrl), {
    status: 302,
  });
  if (location.startsWith("/")) {
    response.headers.set("location", location);
  }
  return response;
}

function parseDirectAccessQuery(request: Request) {
  const url = new URL(request.url);
  return directAccessInputSchema.safeParse({
    nodeId: url.searchParams.get("nodeId") ?? "",
    relativePath:
      url.searchParams.get("relativePath") ||
      url.searchParams.get("path") ||
      "",
  });
}

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "storage:read" },
    async ({ session }) => {
      const parsed = parseDirectAccessQuery(request);
      if (!parsed.success)
        return jsonResponse(
          { error: apiCopy("apiCopy.missing.nodeid.or.relativepath.3659e972") },
          { status: 400 },
        );

      const payload = await resolveDirectAccessPayload(gatewayPolicy, {
        ...parsed.data,
        session,
      });
      if ("status" in payload) return jsonResponse(payload.body, { status: payload.status });

      const shouldForceDownload = parseSearchParams(
        request,
        directAccessDownloadQuerySchema,
      ).download;
      const redirectUrl = payload.mode === "direct-url"
        ? shouldForceDownload
          ? forceAttachmentFallbackUrl(payload.url)
          : payload.url
        : shouldForceDownload
          ? forceAttachmentFallbackUrl(payload.fallbackUrl)
          : payload.fallbackUrl;
      return redirectToDirectAccessLocation(redirectUrl, request.url);
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { permission: "storage:read", rateLimit: UPLOAD_LIMIT, bodySchema: directAccessInputSchema },
    async ({ session, body }) => {
      const payload = await resolveDirectAccessPayload(gatewayPolicy, {
        ...body,
        session,
      });
      if ("status" in payload) return jsonResponse(payload.body, { status: payload.status });
      return jsonResponse(payload);
    },
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    { permission: "storage:read", rateLimit: UPLOAD_LIMIT },
    async () => {
      // Compatibility no-op for old clients (direct-access mode is a
      // per-storage-node setting managed through the node endpoints). It must
      // not write an audit entry: "storage.direct-access.stop" events for a
      // stop that never happened poison the compliance trail.
      return jsonResponse({ stopped: true, mode: "managed-download" });
    },
  );
}
