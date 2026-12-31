import { z } from "zod";

export const RECENT_TASK_STATUSES = ["pending", "running", "completed", "failed", "rejected", "cancelled", "paused"] as const;

export const recentTasksInput = z.strictObject({
  limit: z.number().int().min(1).max(50).optional().describe("How many tasks to return (1-50, default 20)."),
  status: z.enum(RECENT_TASK_STATUSES).optional().describe("Only tasks in this state."),
});

export const commandResultInput = z.strictObject({
  id: z.string().trim().min(1).max(64).describe("The command request id."),
});

export const serverReference = z.string().trim().min(1).max(200)
  .describe("The server's id, or its exact name as servers (list) shows it.");
export const serverInput = z.strictObject({ server: serverReference });
export const diagnosisInput = serverInput.extend({
  hours: z.number().int().min(1).max(168).optional().describe("Look back this many hours (1-168, default 24)."),
});

/** Omit the draft marker, which some model clients reject in tool declarations. */
export function toolInputSchema(input: z.ZodType) {
  const { $schema: _draft, ...schema } = z.toJSONSchema(input, { io: "input" });
  return schema;
}

/** A hosted operation advertises and parses the same schema as its MCP counterpart. */
export function hostedInput(input: z.ZodType<Record<string, unknown>>) {
  return { input, parameters: toolInputSchema(input) };
}
