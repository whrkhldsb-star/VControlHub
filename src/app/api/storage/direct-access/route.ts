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
import { isRequestHttps } from "@/lib/http/request-https";
import { createLogger } from "@/lib/logging";

const logger = createLogger("api:storage:direct-access");

export const dynamic = "force-dynamic";

const gatewayPolicy = {
  windowsProtocol: WINDOWS_ROOT_PROTOCOL,
  linuxProtocol: DIRECT_GATEWAY_LINUX_FILE_PROTOCOL,
  windowsKeyVersion: DIRECT_GATEWAY_KEY_WINDOWS,
  perServerKeyVersion: DIRECT_GATEWAY_KEY_PER_SERVER,
  matchesEndpoint: isServerStorageEndpoint,
  signingKey: directGatewaySigningKey,
};

/** Both the gateways and the relay routes answer `download=1` with an attachment disposition. */
function asAttachment(location: string) {
  return `${location}${location.includes("?") ? "&" : "?"}download=1`;
}

/** Browsers block a download that a page served over HTTPS is redirected to over plain HTTP. */
function isBlockedInsecureDownload(request: Request, gatewayUrl: string) {
  return isRequestHttps(request) && gatewayUrl.startsWith("http://");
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

      const download = parseSearchParams(request, directAccessDownloadQuerySchema).download;
      const payload = await resolveDirectAccessPayload(gatewayPolicy, {
        ...parsed.data,
        session,
      });
      if ("status" in payload) {
        // A download must not fail because no direct link could be issued: once the request is authorized,
        // the relay serves the same file. Authorization and path refusals carry no relay link.
        const relay = download ? payload.body.fallbackUrl : undefined;
        if (!relay) return jsonResponse(payload.body, { status: payload.status });
        logger.warn("direct download link was not issued; relaying through the hub", { nodeId: parsed.data.nodeId, reason: payload.body.error });
        return redirectToDirectAccessLocation(asAttachment(relay), request.url);
      }

      const direct = payload.mode === "direct-url" && !(download && isBlockedInsecureDownload(request, payload.url))
        ? payload.url
        : null;
      const location = direct ?? payload.fallbackUrl;
      return redirectToDirectAccessLocation(download ? asAttachment(location) : location, request.url);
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
