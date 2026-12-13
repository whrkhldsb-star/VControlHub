import { z } from "zod";

import { AGENT_POLL_LIMIT, withRateLimit } from "@/lib/http/rate-limit-presets";
import { readRequestBodyBuffer } from "@/lib/http/request-body";
import {
  agentSelfUpdateFor,
  authenticateServerAgent,
  claimNextServerAgentJob,
  completeServerAgentJob,
  drainWindowsAgentForRestart,
  heartbeatServerAgentJob,
  updateServerAgentHeartbeat,
} from "@/lib/server/agent-service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const dbText = (limit: number) => z.string().max(limit).transform(value => value.replaceAll("\0", ""));

const bodySchema = z.object({
  version: dbText(64).optional(),
  capabilities: z.array(dbText(64)).max(20).optional(),
  metricsRaw: dbText(64_000).optional(),
  error: dbText(1000).nullable().optional(),
  heartbeatJobId: z.string().min(1).max(128).regex(/^[^\0]+$/).optional(),
  /** The Agent is shutting down: it hands in a result and takes no new job. */
  stopping: z.boolean().optional(),
  /** The Windows installer needs a drain acknowledgement before stopping the task. */
  installDrain: z.boolean().optional(),
  /** A self-update version the Agent failed to install and is not retrying yet. */
  updateFailed: dbText(64).optional(),
  result: z.object({
    jobId: z.string().min(1).max(128).regex(/^[^\0]+$/),
    stdout: z.string().max(8 * 1_048_576).optional(),
    stderr: z.string().max(1_048_576).optional(),
    exitCode: z.number().int().min(-1).max(255),
  }).optional(),
});

/** Schema ceilings (8 MiB stdout + 1 MiB stderr) plus JSON framing headroom. */
const MAX_AGENT_POLL_BODY_BYTES = 10 * 1_048_576;

function unauthorizedAgent() {
  return jsonResponse({ error: "Unauthorized agent" }, { status: 401 }); // api-copy-audit: allow -- stable machine protocol
}

// guardMode: bearer
export async function POST(request: Request) {
  // `/api/agent/` is a public prefix in the proxy (the Bearer token is verified
  // here instead), and the token regex is trivially matchable, so an anonymous
  // caller could force one `server.findUnique` per request before auth rejects
  // it. Limit by IP first, ahead of that lookup. The budget is well above a real
  // agent's cadence — see AGENT_POLL_LIMIT.
  const rateLimit = await withRateLimit(request, AGENT_POLL_LIMIT);
  if (!rateLimit.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded" }, // api-copy-audit: allow -- stable machine protocol
      {
        status: 429,
        headers: { "Retry-After": String(Math.ceil(rateLimit.retryAfterMs / 1000)) },
      },
    );
  }
  const authorization = request.headers.get("authorization") ?? "";
  const agent = await authenticateServerAgent(authorization.replace(/^Bearer\s+/i, ""));
  if (!agent) return unauthorizedAgent();
  // Bounded read instead of request.json(): the schema allows ~9 MiB of
  // stdout/stderr, but a chunked body with no Content-Length must not turn
  // the public prefix into an unbounded memory sink.
  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(
      (await readRequestBodyBuffer(request, MAX_AGENT_POLL_BODY_BYTES)).toString("utf8"),
    );
  } catch {
    rawPayload = null;
  }
  const parsed = bodySchema.safeParse(rawPayload);
  if (!parsed.success) return jsonResponse({ error: "Invalid agent payload" }, { status: 400 }); // api-copy-audit: allow -- stable machine protocol
  const identity = { serverId: agent.id, agentTokenHash: agent.agentTokenHash };
  const current = await updateServerAgentHeartbeat({ ...parsed.data, ...identity });
  if (!current) return unauthorizedAgent();
  const installDrain = parsed.data.stopping && parsed.data.installDrain;
  if (current === "draining") return jsonResponse({ pollAfterMs: 5_000, job: null, ...(installDrain ? { drained: false } : {}) });
  if (parsed.data.result) {
    const accepted = await completeServerAgentJob({ ...parsed.data.result, ...identity });
    if (!accepted) return unauthorizedAgent();
  }
  if (parsed.data.heartbeatJobId) {
    const heartbeat = await heartbeatServerAgentJob({ ...identity, jobId: parsed.data.heartbeatJobId });
    if (!heartbeat.ok) return unauthorizedAgent();
    return jsonResponse({ pollAfterMs: 5_000, cancelled: heartbeat.cancelled, job: null });
  }
  // A job claimed now would never run: its Agent is about to exit.
  if (installDrain) {
    const drained = await drainWindowsAgentForRestart(agent.id, agent.agentTokenHash);
    if (drained === null) return unauthorizedAgent();
    return jsonResponse({ pollAfterMs: 5_000, job: null, drained });
  }
  if (parsed.data.stopping) return jsonResponse({ pollAfterMs: 5_000, job: null });
  const claim = await claimNextServerAgentJob(agent.id, agent.agentTokenHash, { includeStatus: true });
  if (claim.status === "invalid_credential") return unauthorizedAgent();
  if (claim.status === "draining") return jsonResponse({ pollAfterMs: 5_000, job: null });
  if (claim.status === "suspended") return jsonResponse({ pollAfterMs: 30_000, job: null });
  if (claim.status === "claimed") {
    const { job } = claim;
    return jsonResponse({ pollAfterMs: 0, job: { id: job.id, command: job.command, timeoutMs: job.timeoutMs } });
  }
  // Only an idle poll carries an update, so queued work is never held up by it.
  const update = agentSelfUpdateFor({
    ...parsed.data,
    requestHost: request.headers.get("x-forwarded-host") ?? request.headers.get("host"),
  });
  return jsonResponse({ pollAfterMs: update ? 0 : 5_000, job: null, ...(update ? { update } : {}) });
}
