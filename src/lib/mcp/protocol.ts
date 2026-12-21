/**
 * The part of the Model Context Protocol a tools-only server speaks over Streamable HTTP: stateless, every request
 * answered with one JSON body, never an event stream or an `Mcp-Session-Id`. JSON-RPC 2.0 framing without batches,
 * which the 2025-06-18 revision withdrew. Pure: no database, no session.
 */
import { t } from "@/lib/i18n/service-translations";
import { isRecord } from "@/lib/type-guards";

/** Newest first. A client asking for a revision not listed is answered with the newest (the spec's negotiation). */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"] as const;

export const JSON_RPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  /** A failure of the transport rather than of a message: authentication, method, size (the SDKs' code for it). */
  transport: -32000,
} as const;

export type JsonRpcId = string | number;
export type JsonRpcFailure = { code: number; message: string };

/** A message a client sent: a request (answered), a notification or a response to us (both acknowledged with 202). */
export type IncomingMessage =
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string }
  | { kind: "response" };

export function isSupportedProtocolVersion(version: string): boolean {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === "string" && isSupportedProtocolVersion(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
}

function isRequestId(value: unknown): value is JsonRpcId {
  // MCP narrows JSON-RPC here: a request id is never null.
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** The message in a request body, or the JSON-RPC error that refuses it (a parse error or an invalid request). */
export function readJsonRpcMessage(body: string, parseErrorMessage: string): IncomingMessage | JsonRpcFailure {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { code: JSON_RPC_ERROR.parseError, message: parseErrorMessage };
  }
  if (Array.isArray(value)) return { code: JSON_RPC_ERROR.invalidRequest, message: t("backend.mcp.batchUnsupported") };
  const invalid = { code: JSON_RPC_ERROR.invalidRequest, message: t("backend.mcp.invalidRequest") };
  if (!isRecord(value) || value.jsonrpc !== "2.0") return invalid;
  if ("method" in value) {
    if (typeof value.method !== "string" || !value.method) return invalid;
    if ("params" in value && !isRecord(value.params) && !Array.isArray(value.params)) return invalid;
    if (!("id" in value)) return { kind: "notification", method: value.method };
    return isRequestId(value.id) ? { kind: "request", id: value.id, method: value.method, params: value.params } : invalid;
  }
  // A response to a request of ours: this server sends none, so there is nothing to match it against.
  return isRequestId(value.id) && ("result" in value || isRecord(value.error)) ? { kind: "response" } : invalid;
}

export function rpcResult(id: JsonRpcId, result: Record<string, unknown>) {
  return { jsonrpc: "2.0" as const, id, result };
}

export function rpcError(id: JsonRpcId | null, failure: JsonRpcFailure) {
  return { jsonrpc: "2.0" as const, id, error: { code: failure.code, message: failure.message } };
}
