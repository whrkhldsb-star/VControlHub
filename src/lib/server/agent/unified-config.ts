import { z } from "zod";

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const httpsUrl = z.url({ protocol: /^https$/ }).transform(raw => new URL(raw)).refine(url => {
  return !url.username && !url.password && !/[?#]/.test(url.href);
});
export const agentHubOrigin = httpsUrl.refine(url => url.pathname === "/").transform(url => url.origin);

/** Pins are supplied by the operator independently of the downloaded manifest. */
export const agentUpdateSource = z.strictObject({
  manifestUrl: httpsUrl.refine(url => !url.pathname.endsWith("/")).transform(url => url.href),
  channel: identifier,
  publicKeys: z.record(identifier, z.base64().length(44).regex(/^[A-Za-z0-9+/]{43}=$/))
    .refine(keys => Object.keys(keys).length > 0),
  checkIntervalSeconds: z.int().positive().max(9_223_372_036).optional(),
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
