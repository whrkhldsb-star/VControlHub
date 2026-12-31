/**
 * POST /api/mcp: one JSON-RPC message per request, answered with one JSON body (Streamable HTTP, stateless).
 *
 * Only a personal API token authenticates. The proxy lets a cookie-only request through with its CSRF pair, so this
 * endpoint must refuse one itself: it never reads the session cookie. A request a browser sends for a page on another
 * origin is refused before the token is looked at: its Origin must be the hub's public origin, which a page that
 * rebound its own DNS name to the hub cannot claim, and the origin the request came in on.
 */
import { authenticateBearerForOperations, hasBearerAuthorization } from "@/lib/auth/bearer-token";
import { apiCopy } from "@/lib/i18n/api-copy";
import { readRequestBodyBuffer, RequestBodyTooLargeError } from "@/lib/http/request-body";
import { isCrossSiteFormPost } from "@/lib/http/request-origin";
import { t } from "@/lib/i18n/service-translations";
import { isRecord } from "@/lib/type-guards";
import {
  isSupportedProtocolVersion, JSON_RPC_ERROR, negotiateProtocolVersion, readJsonRpcMessage, rpcError, rpcResult,
  SUPPORTED_PROTOCOL_VERSIONS, type IncomingMessage,
} from "./protocol";
import type { McpCallContext } from "./tool-types";
import { callTool, listTools, MCP_PERMISSIONS } from "./tools";

/** Bound the whole JSON-RPC envelope including any nested REST request. */
const MAX_BODY_BYTES = 256 * 1024;

/** The endpoint's own revision, not the hub's release: it changes when the tools do. */
const SERVER_INFO = { name: "vcontrolhub", title: "VControlHub", version: "2.0.0" };

const INSTRUCTIONS = [
  'Call a tool with {"action":"…","input":{…}}. Use only actions listed for this token.',
  'For example, servers with {"action":"list"}, then {"action":"status","input":{"server":"id"}}.',
  "Status reads stored samples. Use probe for a current monitor reading and diagnosis for recent evidence.",
  "Use services for service lists, logs and changes, commands for preview, execution, output and cancellation, tasks for recent activity.",
  "The token and target policies both apply. When waitingForApproval is true, send the owner the returned URL.",
  "Use api with action list to discover other authorized site operations, then action call for a JSON request.",
].join(" ");

/** What the route supplies: its request id, the hub's public origin, the command budget and the website links. */
export type McpEndpoint = Pick<McpCallContext, "requestId" | "links" | "spendCommandBudget" | "callApi"> & { publicOrigin: string };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

/** A refusal of the HTTP request itself: a JSON-RPC error without an id, as the MCP SDKs send one. */
function transportError(status: number, message: string, headers?: Record<string, string>): Response {
  return json(rpcError(null, { code: JSON_RPC_ERROR.transport, message }), status, headers);
}

function unauthorized(message: string, invalidToken: boolean): Response {
  return transportError(401, message, { "WWW-Authenticate": invalidToken ? 'Bearer error="invalid_token"' : "Bearer" });
}

/** GET (an event stream) and DELETE (ending a session): this endpoint has neither. */
export function mcpMethodNotAllowed(): Response {
  return transportError(405, t("backend.mcp.methodNotAllowed"), { Allow: "POST" });
}

async function answer(message: Extract<IncomingMessage, { kind: "request" }>, context: McpCallContext) {
  switch (message.method) {
    case "initialize": {
      const params = isRecord(message.params) ? message.params : {};
      if (typeof params.protocolVersion !== "string") {
        return rpcError(message.id, { code: JSON_RPC_ERROR.invalidParams, message: t("backend.mcp.invalidParams", { issues: "protocolVersion" }) });
      }
      return rpcResult(message.id, {
        protocolVersion: negotiateProtocolVersion(params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(message.id, {});
    case "tools/list":
      return rpcResult(message.id, { tools: listTools(context.tokenSession) });
    case "tools/call": {
      const outcome = await callTool(message.params, context);
      return "error" in outcome ? rpcError(message.id, outcome.error) : rpcResult(message.id, outcome.result);
    }
    default:
      return rpcError(message.id, { code: JSON_RPC_ERROR.methodNotFound, message: t("backend.mcp.methodNotFound", { method: message.method }) });
  }
}

export async function handleMcpPost(request: Request, endpoint: McpEndpoint): Promise<Response> {
  const origin = request.headers.get("origin");
  if (isCrossSiteFormPost(request) || (origin !== null && origin !== endpoint.publicOrigin)) {
    return transportError(403, t("backend.mcp.foreignOrigin"));
  }
  if (!hasBearerAuthorization(request)) return unauthorized(t("backend.mcp.tokenRequired"), false);
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !isSupportedProtocolVersion(version)) {
    return transportError(400, t("backend.mcp.unsupportedVersion", { version, supported: SUPPORTED_PROTOCOL_VERSIONS.join(", ") }));
  }

  const auth = await authenticateBearerForOperations(request, MCP_PERMISSIONS);
  if (!auth) return unauthorized(t("backend.mcp.tokenRequired"), false);
  if (auth instanceof Response) {
    if (auth.status === 401) return unauthorized(t("api.auth.invalidToken"), true);
    if (auth.status === 403) return transportError(403, t("backend.mcp.noToolScope"));
    // Too many unknown tokens from this address: the answer carries its Retry-After.
    return auth;
  }

  let body: string;
  try {
    body = (await readRequestBodyBuffer(request, MAX_BODY_BYTES)).toString("utf8");
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return transportError(413, apiCopy("apiCopy.request.body.too.large.c49c1143"));
    throw error;
  }
  const message = readJsonRpcMessage(body, apiCopy("apiCopy.request.body.is.not.valid.json.a7ac0ee3"));
  if ("code" in message) return json(rpcError(null, message), 400);
  // A notification, or a response to a request this server never sends: accepted, nothing to answer.
  if (message.kind !== "request") return new Response(null, { status: 202 });
  const context: McpCallContext = {
    requestId: endpoint.requestId, links: endpoint.links, spendCommandBudget: endpoint.spendCommandBudget,
    tokenSession: auth.session, tokenId: auth.tokenId, signal: request.signal, callApi: endpoint.callApi,
  };
  return json(await answer(message, context));
}
