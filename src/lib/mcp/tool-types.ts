import type { z } from "zod";
import type { BearerOperation } from "@/lib/auth/bearer-token";
import type { Permission } from "@/lib/auth/rbac";
import type { SessionPayload } from "@/lib/auth/session";
import type { ApiCall } from "./api-tools";

/** What a tool call may use besides the session narrowed to its own operation. */
export type McpCallContext = {
  /** The token's session for the whole request. A tool that also needs another operation's grants narrows this again. */
  tokenSession: SessionPayload;
  tokenId: string;
  /** Absolute links into the website, on the hub's public origin, that the agent can pass on to its owner. */
  links: { commandRequest(id: string): string; page(path: string): string };
  /** Spends one submission of the command budget POST /api/commands spends, or says how long to wait. */
  spendCommandBudget: () => Promise<{ allowed: boolean; retryAfterMs: number }>;
  requestId: string;
  signal: AbortSignal;
  callApi?: (input: ApiCall) => Promise<unknown>;
};

/** MCP tool annotations: hints a client may show or act on, never a security boundary. */
export type McpToolAnnotations = { title: string; readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false };

export type McpTool<Input = unknown> = {
  name: string;
  /** Written for the model: what the tool does, what it returns and which tool to call next. */
  description: string;
  /** What this token may do with the tool, said after the description when the tools are listed. */
  grantNote?: (session: SessionPayload) => string;
  /** A strict object schema: it validates the arguments and is published as the tool's input schema. */
  input: z.ZodType<Input>;
  /** The permissions of the REST route this tool stands for: the session is narrowed to them before `run`. */
  access: BearerOperation;
  /** Additional permissions checked inside the domain service, visible to discovery too. */
  additionalGrants?: Permission[];
  annotations: McpToolAnnotations;
  run: (input: Input, session: SessionPayload, context: McpCallContext) => Promise<unknown>;
};

/** Erases a tool's input type so tools with different inputs share one list; `run` only ever sees parsed input. */
export function defineTool<Input>(tool: McpTool<Input>): McpTool {
  return tool as unknown as McpTool;
}
