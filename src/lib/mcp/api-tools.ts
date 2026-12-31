import { z } from "zod";
import { ALLOWED_API_TOKEN_SCOPES } from "@/lib/auth/api-token-scopes";
import { verifiedBearerToken } from "@/lib/auth/bearer-token";
import type { SessionPayload } from "@/lib/auth/session";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { supportsJsonCall } from "@/lib/openapi/json-operations";
import { listTokenOperations, pathParameters, tokenInputHint } from "@/lib/openapi/token-operations";
import { mirrorConfirmation, purgeConfirmation } from "@/lib/operations/confirmation";
import { routeAction } from "@/lib/operations/tool-groups";
import { spendServiceReadBudget } from "./service-tools";
import { defineTool } from "./tool-types";

const methods = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const listInput = z.strictObject({
  search: z.string().trim().max(160).optional().describe("Part of a path, scope or grouped action, e.g. tickets or commands.preview."),
  method: methods.optional(),
  details: z.boolean().optional().describe("Include path parameter names and available query and body type hints. A ? marks an optional field."),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const queryValue = z.union([z.string(), z.number(), z.boolean()]);
const revision = z.string().regex(/^[a-f0-9]{64}$/).describe("Exact revision from the preview response for this scope or job.");
const confirmation = z.union([
  z.strictObject({ kind: z.literal(purgeConfirmation.kind), revision, allCustomers: z.boolean().optional() }),
  z.strictObject({ kind: z.literal(mirrorConfirmation.kind), revision, highLoss: z.boolean().optional() }),
]).describe("After reviewing a purge or mirror preview, pass its kind and revision. Set the relevant acknowledgement only for an explicitly confirmed warning.");
const callInput = z.strictObject({
  method: methods,
  path: z.string().min(1).max(240).describe("Exact template from list, including [id] placeholders."),
  params: z.record(z.string(), z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/)).optional().describe("Values for the template, e.g. {id: '…'}."),
  query: z.record(z.string(), z.union([queryValue, z.array(queryValue)])).optional().describe("Query parameters. Use an array for a repeated key."),
  body: z.record(z.string(), z.unknown()).optional().describe("JSON request body for a write."),
  confirmation: confirmation.optional(),
});

export type ApiCall = z.infer<typeof callInput>;

// The directory only reads grants. The chosen handler independently authenticates the token for its exact method
// and path, narrows the session, checks the target, spends its normal rate limit and validates the query and body.
const directoryAccess = { required: ALLOWED_API_TOKEN_SCOPES.filter(scope => scope !== "read"), readOnly: true };

export function visibleOperations(session: SessionPayload) {
  const token = verifiedBearerToken(session);
  if (!token) return [];
  const held = new Set<string>(session.permissions);
  return listTokenOperations().filter(operation =>
    (!operation.requiresUnattended || token.approvalMode === "never") &&
    operation.scopeGroups.every(group => group.some(scope => held.has(scope))));
}

const listOperations = defineTool({
  name: "list_api_operations",
  description: "Find permitted REST operations by path or scope. Set details to true for input hints. Use call for callable entries and REST directly for streams and uploads.",
  input: listInput,
  access: directoryAccess,
  annotations: { title: "List API operations", readOnlyHint: true, openWorldHint: false },
  async run({ search, method, details, offset = 0, limit = 40 }, session) {
    const filter = search?.toLowerCase();
    const matches = visibleOperations(session).filter(op => {
      if (method && method !== op.method) return false;
      const action = routeAction(op);
      return !filter || op.path.toLowerCase().includes(filter) || op.scopeGroups.flat().some(scope => scope.includes(filter))
        || (action && (action.group + "." + action.action).includes(filter));
    });
    const operations = matches.slice(offset, offset + limit).map(op => ({
      ...op, callable: supportsJsonCall(op), ...(details && { inputHint: tokenInputHint(op), action: routeAction(op) }),
    }));
    const next = offset + operations.length;
    return { operations, total: matches.length, nextOffset: next < matches.length ? next : null };
  },
});

const callOperation = defineTool({
  name: "call_api_operation",
  description: "Call a listed JSON operation. Example: {method:'GET',path:'/api/tickets/[id]',params:{id:'…'}}. Resource permissions and approval policies still apply. Returns HTTP status and data.",
  input: callInput,
  access: directoryAccess,
  annotations: { title: "Call API operation", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  async run(input, session, context) {
    const operation = visibleOperations(session).find(op => op.method === input.method && op.path === input.path);
    if (!operation || !supportsJsonCall(operation) || !context.callApi) throw new ForbiddenError(t("backend.mcp.operationUnavailable"));
    const placeholders = pathParameters(operation.path);
    const params = input.params ?? {};
    if (placeholders.length !== Object.keys(params).length || placeholders.some(key => !Object.hasOwn(params, key))) {
      throw new ValidationError(t("backend.mcp.invalidParams", { issues: "params" }));
    }
    if (input.method === "GET" && input.body !== undefined) throw new ValidationError(t("backend.mcp.invalidParams", { issues: "body" }));
    if (input.method === "GET" && (input.path === "/api/servers/[id]/services" || input.path === "/api/servers/[id]/services/log")) {
      await spendServiceReadBudget(context);
    }
    return context.callApi(input);
  },
});

export const apiTools = [listOperations, callOperation];
