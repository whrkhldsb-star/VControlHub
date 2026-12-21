import { AsyncLocalStorage } from "node:async_hooks";

export type Claim = Readonly<{ id: string; workerId: string; attempts: number }>;
const workerClaim = new AsyncLocalStorage<{ claim?: Claim }>();

// Existing workers immediately await claimNextJob and run their timers and
// lifecycle callbacks in that continuation. Allocate a fresh binding before
// the first await so a later poll cannot mutate the previous poll's claim.
// Callers handing a job across async contexts pass its attempts explicitly.
export function beginJobClaim() {
  const binding: { claim?: Claim } = {};
  workerClaim.enterWith(binding);
  return binding;
}

function jobClaimAttempts(id: string, workerId: string, attempts?: number) {
  if (attempts !== undefined) return attempts;
  const bound = workerClaim.getStore()?.claim;
  if (bound?.id === id && bound.workerId === workerId && Number.isInteger(bound.attempts)) return bound.attempts;
  // Every claim counts from attempt one and is bound here or handed on: a callback with neither has lost the identity
  // of the attempt it writes for, and must not guess one.
  throw new Error(`No claim of job ${id} by ${workerId} is bound here: pass the attempt it was claimed with`);
}

export function activeJobClaim(id: string, workerId: string, attempts?: number) {
  return { id, status: "RUNNING" as const, workerId, attempts: jobClaimAttempts(id, workerId, attempts) };
}
