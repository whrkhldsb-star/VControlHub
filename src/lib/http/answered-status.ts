/**
 * Cloudflare answers a 502 or a 504 of the server behind it with a page of its own. The reason a server, a storage
 * node or a provider had given ("Docker is not running", "SSH handshake timed out") was thrown away on the way, and the
 * page could only say "Request failed (HTTP 502)". The two statuses are a gateway's words about the server; an answer
 * of this application with a reason in it leaves as 424 (what it depends on failed), which is passed on as it is, and
 * says in a header which status it was. The browser client reads that back, so no page has to know.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export const ANSWERED_STATUS_HEADER = "x-answered-status";

const FAILED_DEPENDENCY = 424;
const REPLACED_BY_CLOUDFLARE: ReadonlySet<number> = new Set([502, 504]);

/** On every request the server takes, before anything answers it. Only JSON is an answer with a reason. */
export function keepAnswerBehindCloudflare(req: Pick<IncomingMessage, "headers">, res: ServerResponse): void {
  if (!req.headers["cf-ray"]) return;
  const writeHead = res.writeHead;
  res.writeHead = function (this: ServerResponse, status: number, ...rest: unknown[]) {
    const json = /^application\/(?:[\w.-]+\+)?json\b/i.test(String(this.getHeader("content-type") ?? ""));
    if (!json || !REPLACED_BY_CLOUDFLARE.has(status)) return Reflect.apply(writeHead, this, [status, ...rest]) as ServerResponse;
    this.setHeader(ANSWERED_STATUS_HEADER, String(status));
    this.statusMessage = "Failed Dependency";
    return Reflect.apply(writeHead, this, [FAILED_DEPENDENCY, ...rest.filter((part) => typeof part !== "string")]) as ServerResponse;
  } as typeof res.writeHead;
}

/** The answer under the status it was given; any other answer as it is. */
export function asAnswered(response: Response): Response {
  if (response.status !== FAILED_DEPENDENCY) return response;
  const status = Number(response.headers.get(ANSWERED_STATUS_HEADER));
  return REPLACED_BY_CLOUDFLARE.has(status) ? new Response(response.body, { status, headers: response.headers }) : response;
}
