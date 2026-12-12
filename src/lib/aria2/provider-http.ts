/**
 * Aria2 JSON-RPC HTTP adapter.
 *
 * Centralises the `fetch` + JSON-RPC envelope + error mapping for the
 * outbound aria2 RPC calls (addUri / tellStatus / getVersion / etc).
 * The service layer decides *what* to send (method name, params, secret);
 * this adapter decides *how* to send it (HTTP method, JSON encoding,
 * id generation, ok/!ok branching, RPC error vs HTTP error formatting).
 *
 * Why the error mapping lives here: callers should not need to know whether
 * a failure is a 502 (transport down) or a JSON-RPC `error: { code, message }`
 * body — the adapter formats the human-readable string in both cases.
 */

const RPC_HTTP_ERROR_BODY_MAX = 500;
const RPC_TIMEOUT_MS = 15_000;

export type Aria2RpcRequest = {
  url: string;
  method: string;
  params: unknown[];
  secret: string;
};

export type Aria2RpcErrorBody = {
  code?: number;
  message?: string;
};

export type Aria2RpcResponseBody = {
  result?: unknown;
  error?: Aria2RpcErrorBody;
};

export class Aria2GidNotFoundError extends Error {
  readonly code = "ARIA2_GID_NOT_FOUND";
}

// aria2 uses the same RPC code (1) for unrelated failures, including authorization.
// Only a response naming the requested GID proves that a reserved launch can be retried.
function rpcFailure(gid: unknown, error: Aria2RpcErrorBody | undefined, message: string): Error {
  const description = error?.message;
  if (error?.code === 1 && typeof gid === "string" && typeof description === "string") {
    const missing = /^GID ([a-f0-9]+) is not found\.?$/i.exec(description.trim());
    if (missing?.[1]?.toLowerCase() === gid.toLowerCase()) return new Aria2GidNotFoundError(message);
  }
  return new Error(message);
}

function newRpcId(): string {
  // Prefer a unique id — concurrent RPCs in the same ms collide with Date.now alone.
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function postAria2Rpc(req: Aria2RpcRequest): Promise<unknown> {
  const response = await fetch(req.url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: newRpcId(),
      method: req.method,
      params: [`token:${req.secret}`, ...req.params],
    }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    const message = aria2HttpErrorMessage(response.status, errorText);
    // aria2 also sends JSON-RPC refusals with HTTP 400. A proxy can send arbitrary text.
    if (response.status !== 400) throw new Error(message);
    let body: Aria2RpcResponseBody | null;
    try {
      body = JSON.parse(errorText);
    } catch {
      throw new Error(message);
    }
    throw rpcFailure(req.params[0], body?.error, message);
  }

  let data: Aria2RpcResponseBody;
  try {
    data = await response.json() as Aria2RpcResponseBody;
  } catch {
    throw new Error("Aria2 RPC returned an invalid JSON response");
  }
  if (data.error) {
    throw rpcFailure(req.params[0], data.error, aria2RpcErrorMessage(data.error));
  }
  if (!("result" in data)) {
    throw new Error("Aria2 RPC response is missing result");
  }
  return data.result;
}

export function aria2HttpErrorMessage(status: number, errorText: string): string {
  const trimmed = (errorText || "").trim();
  const body = trimmed.length > 0 ? trimmed.slice(0, RPC_HTTP_ERROR_BODY_MAX) : "Unknown error";
  return `Aria2 RPC request failed (${status}): ${body}`;
}

export function aria2RpcErrorMessage(error: Aria2RpcErrorBody): string {
  if (error.message && error.message.length > 0) {
    return `Aria2 RPC error: ${error.message}`;
  }
  return `Aria2 RPC error: ${JSON.stringify(error)}`;
}
