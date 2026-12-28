import { NextRequest } from "next/server";
import { mcpRoutes } from "@/generated/mcp-routes";
import { BusinessError, ForbiddenError } from "@/lib/errors";
import { readRequestBodyBuffer, RequestBodyTooLargeError } from "@/lib/http/request-body";
import { t } from "@/lib/i18n/service-translations";
import type { McpEndpoint } from "@/lib/mcp/endpoint";
import { PEER_ADDRESS_HEADER } from "@/lib/rate-limit/peer-address";

const MAX_RESPONSE_BYTES = 256 * 1024;

async function readApiResult(response: Response) {
  const { status } = response;
  if (status === 204) return { status, data: null };
  if (response.headers.get("content-type")?.includes("application/json")) {
    try {
      const bytes = await readRequestBodyBuffer(response, MAX_RESPONSE_BYTES);
      return { status, data: JSON.parse(bytes.toString("utf8")) as unknown };
    } catch (error) {
      if (!(error instanceof RequestBodyTooLargeError)) throw error;
    }
  }
  await response.body?.cancel();
  // Preserve a successful write's status even if its receipt needs to be retrieved separately.
  return { status, message: t("backend.mcp.responseLimit", { status }) };
}

/** Invoke the existing handler in this process. No client-selected URL, headers, cookies or redirect following. */
export function localApiCaller(source: Request): NonNullable<McpEndpoint["callApi"]> {
  return async ({ method, path, params = {}, query = {}, body }) => {
    const handler = mcpRoutes[method + " " + path];
    if (!handler) throw new ForbiddenError(t("backend.mcp.operationUnavailable"));
    const url = new URL(source.url);
    url.pathname = path.replace(/\[(\w+)\]/g, (_, key: string) => encodeURIComponent(params[key]!));
    url.search = "";
    for (const [key, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
    }
    const headers = new Headers({ "content-type": "application/json" });
    for (const key of ["authorization", "accept-language", "x-forwarded-for", "cf-connecting-ip", PEER_ADDRESS_HEADER]) {
      const value = source.headers.get(key);
      if (value) headers.set(key, value);
    }
    const request = new NextRequest(url, { method, headers, signal: source.signal, body: JSON.stringify(body) });
    const response = await handler(request, params);
    const result = await readApiResult(response);
    if (!response.ok) throw new BusinessError(JSON.stringify(result), undefined, response.status);
    return result;
  };
}
