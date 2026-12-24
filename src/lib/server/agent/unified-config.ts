import { z } from "zod";

export const agentHubOrigin = z.url({ protocol: /^https$/ }).transform(raw => new URL(raw))
  .refine(url => !url.username && !url.password && !/[?#]/.test(url.href) && url.pathname === "/")
  .transform(url => url.origin);

const unifiedInput = z.strictObject({
  hub: agentHubOrigin,
  control: z.strictObject({ token: z.string().regex(/^vca_[!-~]+$/) }),
  files: z.array(z.strictObject({
    token: z.string().regex(/^vcf_[!-~]+$/), root: z.string().trim().min(1), writable: z.boolean(),
  })).optional(),
  stateDir: z.string().min(1).optional(),
});

export function buildUnifiedAgentConfig(input: z.input<typeof unifiedInput>) {
  return JSON.stringify({ version: 2, ...unifiedInput.parse(input) }, null, 2);
}
