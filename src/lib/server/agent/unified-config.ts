import { z } from "zod";

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const httpsUrl = z.url({ protocol: /^https$/ }).transform(raw => new URL(raw)).refine(url => {
  return !url.username && !url.password && !/[?#]/.test(url.href);
});
export const agentHubOrigin = httpsUrl.refine(url => url.pathname === "/").transform(url => url.origin);

/**
 * How long the Agent waits before it offers a release whose activation failed again. It refuses a value
 * outside this range (minRetryCooldown and maxRetryCooldown in agent-files/internal/update/check.go) and
 * waits 24 hours when none is given.
 */
export const AGENT_RETRY_COOLDOWN_SECONDS = { min: 6 * 60 * 60, max: 30 * 24 * 60 * 60 } as const;

/** Pins are supplied by the operator independently of the downloaded manifest. */
export const agentUpdateSource = z.strictObject({
  manifestUrl: httpsUrl.refine(url => !url.pathname.endsWith("/")).transform(url => url.href),
  channel: identifier,
  publicKeys: z.record(identifier, z.base64().length(44).regex(/^[A-Za-z0-9+/]{43}=$/))
    .refine(keys => Object.keys(keys).length > 0),
  checkIntervalSeconds: z.int().positive().max(9_223_372_036).optional(),
  retryCooldownSeconds: z.int().min(AGENT_RETRY_COOLDOWN_SECONDS.min).max(AGENT_RETRY_COOLDOWN_SECONDS.max).optional(),
});

const unifiedInput = z.strictObject({
  hub: agentHubOrigin,
  control: z.strictObject({ token: z.string().regex(/^vca_[!-~]+$/) }),
  files: z.array(z.strictObject({
    token: z.string().regex(/^vcf_[!-~]+$/), root: z.string().trim().min(1), writable: z.boolean(),
  })).optional(),
  stateDir: z.string().min(1).optional(),
  update: agentUpdateSource.extend({
    enabled: z.boolean(),
    serviceManager: z.enum(["systemd", "windows-task", "windows-service"]),
    serviceName: identifier,
  }).optional(),
});

export function buildUnifiedAgentConfig(input: z.input<typeof unifiedInput>) {
  return JSON.stringify({ version: 2, ...unifiedInput.parse(input) }, null, 2);
}
