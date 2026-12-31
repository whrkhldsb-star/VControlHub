import { z } from "zod";
import { rolloutConcurrencySchema } from "@/lib/command/schema";

export const deploymentDraftSchema = z.object({
  templateId: z.string().trim().min(1, "templateId is required"),
  serverIds: z
    .array(z.string().trim().min(1, "Target server is required"))
    .min(1, "At least 1 target server must be selected"),
  variables: z
    .record(z.string().max(64), z.string().max(16_384))
    .refine((obj) => Object.keys(obj).length <= 50)
    .default({}),
  // Rollout of a multi-server deployment (ignored for one target).
  canaryFirst: z.boolean().optional(),
  maxConcurrency: rolloutConcurrencySchema.optional(),
  stopOnFailure: z.boolean().optional(),
});
