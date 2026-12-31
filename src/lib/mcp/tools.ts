/**
 * The tools an agent may call. Each stands for a REST route and carries that route's permissions: a token sees only
 * the tools it may use, and a call acts with the token's session narrowed to its tool (`bearerSessionForOperation`).
 */
import { z } from "zod";
import { bearerSessionForOperation } from "@/lib/auth/bearer-token";
import type { Permission } from "@/lib/auth/rbac";
import type { SessionPayload } from "@/lib/auth/session";
import { isAppError } from "@/lib/errors";
import { zodIssueDetails } from "@/lib/http/parse-search-params";
import { requestParseParams } from "@/lib/http/zod-locale";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { toolInputSchema } from "@/lib/operations/inputs";
import { groupTools, resolveToolCall } from "@/lib/operations/tool-groups";
import { apiTools, visibleOperations } from "./api-tools";
import { commandTools } from "./command-tools";
import { JSON_RPC_ERROR, type JsonRpcFailure } from "./protocol";
import { serverTools } from "./server-tools";
import { serviceTools } from "./service-tools";
import { taskTools } from "./task-tools";
import type { McpCallContext, McpTool } from "./tool-types";

const logger = createLogger("mcp");

const MCP_TOOLS: readonly McpTool[] = [...serverTools, ...serviceTools, ...commandTools, ...taskTools, ...apiTools];

/** Every permission a tool may use: what a token is authenticated for before a call narrows it to one tool. */
export const MCP_PERMISSIONS: Permission[] = [
  ...new Set(MCP_TOOLS.flatMap((tool) => [...tool.access.required, ...(tool.access.optional ?? [])])),
];

/** Published once: the argument schema of each tool, without the draft marker some clients refuse. */
const INPUT_SCHEMAS = new Map(MCP_TOOLS.map((tool) => [tool.name, toolInputSchema(tool.input)]));

function hasDomainGrants(tool: McpTool, session: SessionPayload) {
  return !tool.additionalGrants || tool.additionalGrants.every(grant => session.permissions?.includes(grant));
}

/** What `tools/list` shows this token: only the tools it may call. */
export function listTools(session: SessionPayload) {
  const operations = visibleOperations(session);
  const available = MCP_TOOLS.flatMap((tool) => {
    const granted = bearerSessionForOperation(session, tool.access);
    if (apiTools.includes(tool) && !operations.length) return [];
    return granted && hasDomainGrants(tool, granted) ? [{
      name: tool.name,
      description: tool.grantNote ? `${tool.description} ${tool.grantNote(granted)}` : tool.description,
      parameters: INPUT_SCHEMAS.get(tool.name)!,
      annotations: tool.name === "call_api_operation" && operations.every(op => op.method === "GET")
        ? { ...tool.annotations, readOnlyHint: true, destructiveHint: false } : tool.annotations,
    }] : [];
  });
  return groupTools(available, "mcp").map(({ name, members, description, parameters }) => {
    const tools = available.filter(tool => members.includes(tool.name));
    const title = name[0]!.toUpperCase() + name.slice(1);
    return {
      name, title, description, inputSchema: parameters,
      annotations: {
        title, readOnlyHint: tools.every(tool => tool.annotations.readOnlyHint),
        destructiveHint: tools.some(tool => tool.annotations.destructiveHint), openWorldHint: false,
      },
    };
  });
}

const callParams = z.object({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

function invalidParams(error: z.ZodError): JsonRpcFailure {
  const issues = zodIssueDetails(error).issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message));
  return { code: JSON_RPC_ERROR.invalidParams, message: t("backend.mcp.invalidParams", { issues: issues.join("; ") }) };
}

/** A tool that ran and failed: told to the agent as a result, so it can read and act on it (not a protocol error). */
function toolFailure(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

export type ToolCallAnswer = { result: Record<string, unknown> } | { error: JsonRpcFailure };

export async function callTool(params: unknown, context: McpCallContext): Promise<ToolCallAnswer> {
  const call = callParams.safeParse(params, requestParseParams());
  if (!call.success) return { error: invalidParams(call.error) };
  const resolved = resolveToolCall(call.data.name, call.data.arguments ?? {}, "mcp");
  if (!resolved) return { error: { code: JSON_RPC_ERROR.invalidParams, message: t("backend.mcp.invalidParams", { issues: "action, input" }) } };
  const tool = MCP_TOOLS.find((candidate) => candidate.name === resolved.name);
  if (!tool) return { error: { code: JSON_RPC_ERROR.invalidParams, message: t("backend.mcp.unknownTool", { name: call.data.name }) } };
  const session = bearerSessionForOperation(context.tokenSession, tool.access);
  if (!session) {
    return { result: toolFailure(t("backend.mcp.toolNotAllowed", { tool: tool.name, scopes: tool.access.required.join(", ") })) };
  }
  if (!hasDomainGrants(tool, session)) return { result: toolFailure(apiCopy("apiCopy.insufficient.permissions.37e6815b")) };
  const input = tool.input.safeParse(resolved.args, requestParseParams());
  if (!input.success) return { error: invalidParams(input.error) };
  try {
    const value = await tool.run(input.data, session, context);
    return { result: { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] } };
  } catch (error) {
    // Expected refusals (scope, approval rules, unknown ids) carry a sentence for people; anything else stays in the log.
    if (isAppError(error)) return { result: toolFailure(error.message) };
    logger.error("tool failed", error, { tool: tool.name, requestId: context.requestId });
    return { result: toolFailure(t("backend.mcp.toolFailed", { tool: tool.name, requestId: context.requestId })) };
  }
}
