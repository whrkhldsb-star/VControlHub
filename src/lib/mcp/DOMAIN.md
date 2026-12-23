# MCP endpoint (`src/lib/mcp`)

Read this before changing `src/lib/mcp` or `src/app/api/mcp`. When you change an invariant, update this file in the same commit.

## What it owns

`POST /api/mcp`: the Model Context Protocol (Streamable HTTP, stateless, one JSON answer per request) through which an outside AI agent operates the hub with its owner's personal API token. It owns no data: each tool adapts a domain's public functions and stands for one REST route.

| File | Owns |
|---|---|
| `protocol.ts` | JSON-RPC framing without batches, protocol versions (2025-06-18, 2025-03-26), error codes |
| `endpoint.ts` | The HTTP exchange: Origin, token, body size, method dispatch, transport errors |
| `tools.ts`, `tool-types.ts` | The tool list per token, argument validation, results and `isError` failures |
| `server-tools.ts`, `command-tools.ts`, `command-result.ts`, `task-tools.ts` | The tools |

## Invariants

1. **A token, never a cookie.** Only `Authorization: Bearer` authenticates; the session cookie is never read (the proxy passes a cookie-only POST with its CSRF pair). A 401 carries `WWW-Authenticate: Bearer`. A request with an Origin other than the hub's public origin is refused before the token is looked up.
2. **Each tool is its REST route.** A tool's `access` repeats the required and optional permissions of the route it stands for. `authenticateBearerForOperations` grants their union (token scopes ∩ the owner's current permissions, platform-only ones excluded, under the token's customer); `bearerSessionForOperation` narrows the session for each call, and a write never rests on a `:read` permission. `tools/list` shows only the tools the token may call.
3. **Never weaker than the website.** `run_command` files through `createCommandSchema` and `createCommandRequest(…, "api")` with origin `API`, writes the same `command.submit` audit entry (risk, servers, the start of the command) naming the token as well (its id, name, prefix and suffix), and spends the `/api/commands` command budget. Without `command:execute` the request waits for approval instead of being refused; a command of high or critical risk always waits (`filedByAgent`, command invariant 3). `cancel_command` is `cancelCommandRequest` with the `command.cancel` entry, which names the token the same way. The request itself keeps the token it was filed with in `policyEvidence.apiToken` (command domain); a later rename or revocation does not change it.
4. **Output as stored.** `get_command_result` reads `getCommandRequestDetailForViewer`: customer scope, who may see a command's text and output, and masking as on the website, with the newest 16,384 / 8,192 characters per stream and flags when the start was cut.
5. **Failures are results.** An `AppError` from a tool becomes a result with `isError: true` and its sentence; any other error is logged and reported by request id. Protocol mistakes (parse error, invalid request, unknown method or tool, invalid arguments) are JSON-RPC errors.

## Tests

- `__tests__/endpoint.test.ts`: protocol, authentication, Origin, tool list per permission, results and failures.
- `__tests__/command-tools.test.ts`: target resolution, approval routing, output limits.
- `__tests__/command-tools.integration.test.ts` (PostgreSQL): the request a website submission creates, customer scope, approval without `command:execute`, critical commands, reading and cancelling.
- `__tests__/token-attribution.integration.test.ts` (PostgreSQL): the token kept with a request and named in its entries; withdrawn tokens still presented, recorded once per token and hour.
