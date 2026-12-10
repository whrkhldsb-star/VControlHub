/**
 * TR-023 M04: Playbook zod schemas — input validation for the API routes.
 *
 * Why zod at the API boundary?
 * - The Playbook model stores `triggerConfig` and `steps` as JSON, so we
 *   need a single source of truth for "what does a valid playbook look
 *   like" that the form, the API, and the executor all consume.
 * - The trigger config is a discriminated union (cron vs metric); the
 *   editor must surface one form per type. zod's `discriminatedUnion`
 *   gives us type narrowing without a manual switch.
 */

import { z } from "zod";

import {
  METRICS,
  OPERATORS,
  STEP_TYPES,
  TRIGGER_TYPES,
} from "./types";
import { validateWebhookUrlSyntax } from "@/lib/security/webhook-url";
import { isValidPlaybookCronExpression } from "./trigger-utils";

export const MAX_PLAYBOOK_STEPS = 32;
export const MAX_PLAYBOOK_RETRIES = 5;

export const playbookRetrySchema = z.number().int().min(0).max(MAX_PLAYBOOK_RETRIES);

const stepNameSchema = z
  .string()
  .trim()
  .min(1, "Step name is required")
  .max(80, "Step name must be at most 80 characters");

const runCommandConfigSchema = z.object({
  command: z.string().trim().min(1, "Command is required").max(10_000),
  // Must pick targets at write-time: createCommandRequest requires ≥1 serverId
  // and the create UI previously left this empty, so runs always failed at execute.
  serverIds: z
    .array(z.string().min(1))
    .min(1, "At least 1 target VPS must be selected")
    .max(64, "Single step supports at most 64 VPS"),
  variables: z.record(z.string(), z.string()).optional(),
});

const sendNotificationConfigSchema = z.object({
  recipientUserId: z.string().trim().min(1, "Recipient is required"),
  subject: z.string().trim().min(1, "Subject is required").max(200),
  body: z.string().trim().min(1, "Content is required").max(2_000),
});

const callWebhookConfigSchema = z.object({
  url: z
    .string()
    .trim()
    .max(2_000)
    .superRefine((raw, ctx) => {
      const result = validateWebhookUrlSyntax(raw);
      if (!result.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
      }
    }),
  method: z.enum(["GET", "POST", "PUT"]),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().max(20_000).optional(),
});

const stepSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: stepNameSchema,
    type: z.enum(STEP_TYPES),
    retry: playbookRetrySchema.default(0),
    timeoutSec: z.number().int().min(1).max(3_600).default(60),
  })
  .and(
    z.union([
      z.object({
        type: z.literal("run_command"),
        config: runCommandConfigSchema,
      }),
      z.object({
        type: z.literal("send_notification"),
        config: sendNotificationConfigSchema,
      }),
      z.object({
        type: z.literal("call_webhook"),
        config: callWebhookConfigSchema,
      }),
    ]),
  );

const cronTriggerConfigSchema = z.object({
  expression: z
    .string()
    .trim()
    .min(1, "Cron expression is required")
    .max(120)
    .refine(
      isValidPlaybookCronExpression,
      "Cron expression must be a valid 5-field expression (minute hour day month weekday)",
    ),
});

const metricTriggerConfigSchema = z.object({
  metric: z.enum(METRICS),
  operator: z.enum(OPERATORS),
  threshold: z.number().finite(),
});

// A manual playbook has no trigger settings. Strict, so a mistyped cron or metric config is reported as that
// instead of being read as "nothing to configure".
const manualTriggerConfigSchema = z.object({}).strict();

const triggerConfigSchema = z.union([
  cronTriggerConfigSchema,
  metricTriggerConfigSchema,
  manualTriggerConfigSchema,
]);

export const playbookStepsSchema = z
  .array(stepSchema)
  .min(1, "At least 1 step is required")
  .max(MAX_PLAYBOOK_STEPS, "At most 32 steps are allowed")
  // A run tracks its steps by id: a second step with a taken id was taken
  // for done and skipped, and the run still reported success.
  .superRefine((steps, ctx) => {
    const seen = new Set<string>();
    steps.forEach((step, index) => {
      if (seen.has(step.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "id"], message: `Step id "${step.id}" is used by more than one step` });
      }
      seen.add(step.id);
    });
  });

const baseCreatePlaybookObject = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  description: z.string().trim().max(500).optional().nullable(),
  triggerType: z.enum(TRIGGER_TYPES),
  // Absent means "nothing to configure", which only a manual playbook may say (checked below).
  triggerConfig: triggerConfigSchema.default({}),
  steps: playbookStepsSchema,
  chainRetry: playbookRetrySchema.default(0),
  enabled: z.boolean().default(true),
});

export const createPlaybookSchema = baseCreatePlaybookObject.superRefine(
  (value, ctx) => {
    if (value.triggerType === "cron" && !("expression" in value.triggerConfig)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["triggerConfig"],
        message: "Cron trigger requires the expression field",
      });
    }
    if (value.triggerType === "metric" && !("metric" in value.triggerConfig)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["triggerConfig"],
        message: "Metric trigger requires metric / operator / threshold fields",
      });
    }
  },
);

/**
 * Update schema — every field optional except the `id` we route to.
 *
 * zod 4 forbids `.partial()` on object schemas carrying refinements, so we
 * build the partial shape explicitly instead of chaining `.partial()`. The
 * field set mirrors `baseCreatePlaybookObject`.
 */
export const updatePlaybookSchema = z
  .object({
    id: z.string().min(1),
    name: baseCreatePlaybookObject.shape.name.optional(),
    description: baseCreatePlaybookObject.shape.description,
    triggerType: baseCreatePlaybookObject.shape.triggerType.optional(),
    // The bare union, not the creation field: its default would send `{}` with every update (see below).
    triggerConfig: triggerConfigSchema.optional(),
    steps: baseCreatePlaybookObject.shape.steps.optional(),
    // Not the creation fields: zod 4 fills a `.default()` in for an absent key even under `.optional()`, so every
    // update said "enabled, no chain retries". Switching a playbook on or off reset its chain retries to 0, claiming
    // one (`{ id, claimOwnership }`) or renaming it switched a disabled playbook back on, and every update needed
    // playbook:run (the switch and the retries take it).
    chainRetry: playbookRetrySchema.optional(),
    enabled: z.boolean().optional(),
    /** Make the caller the owner whose permissions scheduled runs use. */
    claimOwnership: z.literal(true).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.triggerType !== undefined && value.triggerConfig !== undefined) {
      if (
        value.triggerType === "cron" &&
        !("expression" in value.triggerConfig)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["triggerConfig"],
          message: "Cron trigger requires the expression field",
        });
      }
      if (
        value.triggerType === "metric" &&
        !("metric" in value.triggerConfig)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["triggerConfig"],
          message: "Metric trigger requires metric / operator / threshold fields",
        });
      }
    }
  });

export type CreatePlaybookInput = z.infer<typeof createPlaybookSchema>;
export type UpdatePlaybookInput = z.infer<typeof updatePlaybookSchema>;

export const idQuerySchema = z.object({
  id: z.string().trim().min(1),
});
