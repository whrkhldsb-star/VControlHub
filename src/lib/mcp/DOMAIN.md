# MCP endpoint (`src/lib/mcp`)

Read this before changing `src/lib/mcp` or `src/app/api/mcp`. When you change an invariant, update this file in the same commit.

## What it owns

`POST /api/mcp`: the Model Context Protocol (Streamable HTTP, stateless, one JSON answer per request) through which an outside AI agent operates the hub with its owner's personal API token. It owns no data: each tool adapts a domain's public functions and stands for one REST route.

| File | Owns |
|---|---|
| `protocol.ts` | JSON-RPC framing without batches, protocol versions (2025-06-18, 2025-03-26), error codes |
| `endpoint.ts` | The HTTP exchange: Origin, token, body size, method dispatch, transport errors |
| `tools.ts`, `tool-types.ts` | The tool list per token, argument validation, results and `isError` failures |
| `server-tools.ts`, `service-tools.ts`, `command-tools.ts`, `command-result.ts`, `task-tools.ts` | The tools |
| `agent-command.ts` | The one path an agent's command is filed on: budget, targets, request, audit entry, answer |
| `api-tools.ts`, `src/app/api/mcp/call-api.ts` | The token's REST directory and local dispatch of its JSON operations |

## Invariants

1. **A token, never a cookie.** Only `Authorization: Bearer` authenticates; the session cookie is never read (the proxy passes a cookie-only POST with its CSRF pair). A 401 carries `WWW-Authenticate: Bearer`. A request with an Origin other than the hub's public origin is refused before the token is looked up.
2. **Each tool is its REST route.** A tool's `access` derives from the route's guard in `operations/access.ts`, which the static route analyzer also reads. `authenticateBearerForOperations` grants their union (token scopes ∩ the owner's current permissions, platform-only ones excluded, under the token's customer); `bearerSessionForOperation` narrows the session for each call, and a write never rests on a `:read` permission. `tools/list` shows only the tools the token may call.
3. **One command path.** REST and MCP file through `submitPersonCommand` with origin `API`. Both spend the command budget and record the token in submission and cancellation audits. The verified token sets a minimum review policy (command invariant 3). The target's policy and required human decisions still apply. The request keeps the token identity and mode in `policyEvidence.apiToken`, including after a rename or revocation.
   For a keyed submission the picker still resolves visible references. The command domain checks for a matching receipt before checking availability for a new request, so losing contact after submission does not hide the receipt.
   `commands.preview` and `commands.run` share target order, requested approval and rollout fields. Preview reads the live policy without filing. Submission evaluates it again. REST, chat and MCP share the receipt fields in `command/receipt.ts`. A replay adds `replayed: true`.
4. **Output as stored.** `get_command_result` reads `getCommandRequestDetailForViewer`: customer scope, who may see a command's text and output, and masking as on the website, with the newest 16,384 / 8,192 characters per stream and flags when the start was cut.
5. **Services use the services page's domain.** The list and log are bounded, masked direct reads under `server:read`, server connect access and, for logs, `command:read`. They share a 30-per-minute token budget. Changes use the command path above. Stopping or disabling a platform dependency on its own host always waits for a person.
6. **Failures are results.** An `AppError` from a tool becomes a result with `isError: true` and its sentence. REST calls preserve the HTTP status and bounded JSON response on both success and failure. Any other error is logged and reported by request id. Protocol mistakes (parse error, invalid request, unknown method or tool, invalid arguments) are JSON-RPC errors.
7. **Discovery and dispatch share a directory.** Filter by current grants before grouping with `operations/tool-groups.ts`. Each call carries an `action` and its `input`. Old individual names resolve to the same operations. The `api` group lists the REST templates from OpenAPI. A JSON call requires an exact method and template, with path values separate. The generated registry invokes the route inside this process. Its normal guard rechecks the bearer, limits, resource access and body. The caller cannot supply a host, URL or headers. Streams and multipart requests use REST directly.
8. **Input hints are descriptive.** `api.list` with `details: true` and OpenAPI use the same optional path, body and query hints. The route catalog generator reads the handlers' declared types statically. Refinements, conditional permission checks and defaults remain with the handler.
9. **A review receipt is bound to one operation.** The directory publishes the preview method, query, conditional branch and extra acknowledgement for a share purge or destructive mirror. `api.call` accepts `confirmation` with that kind, the preview revision and its optional warning flag. Only the matching branch can send those fixed headers. The browser uses the same encoding. The destination checks the revision and scope against the actual set before deletion.
10. **Sample times matter.** `servers.status` and `servers.diagnosis` read stored evidence. Only `servers.probe` invokes the server monitor route, including its 30-second cache and endpoint checks. The REST directory and OpenAPI expose these operation addresses and freshness from the same registry.

## Tests

- `src/app/api/mcp/__tests__/route.test.ts`: protocol, authentication, Origin, tool list per permission, results and failures.
- `__tests__/command-tools.test.ts`: target resolution, approval routing, output limits.
- `__tests__/command-tools.integration.test.ts` (PostgreSQL): the request a website submission creates, customer scope, approval without `command:execute`, critical commands, reading and cancelling.
- `__tests__/service-tools.test.ts`: the services tools on both systems: lists, search, cuts, scope, refusals, budgets, what a change files.
- `__tests__/service-tools.integration.test.ts` (PostgreSQL): a change that runs, waits, is severe or stops what the platform stands on; the rest of a mark; customer scope.
- `__tests__/token-attribution.integration.test.ts` (PostgreSQL): the token kept with a request and named in its entries; withdrawn tokens still presented, recorded once per token and hour.
