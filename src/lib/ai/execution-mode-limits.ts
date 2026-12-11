/**
 * The budgets of the AI execution modes, as plain values: the server's rules (`./execution-mode`) and the page (the
 * Full auto dialog, the request schemas) read the same numbers. Nothing here imports the authorization or the risk
 * classifier, so the browser bundle can use it.
 */
import type { AiAutomationMode } from "@prisma/client";

/** Automatic changes one user turn may make in AUTO (the historic flat cap, kept for callers that import it). */
export const MAX_MUTATING_STEPS_PER_TURN = 6;
/**
 * Automatic changes one user turn may make in FULL_AUTO: an install, its configuration, a restart, a deploy and the
 * checks between them are one job, and six steps used to stop it halfway to ask for a confirmation.
 */
export const MAX_MUTATING_STEPS_FULL_AUTO = 20;
/** The largest per-turn budget of any mode: an unknown spend is counted as this much (fail closed in every mode). */
export const MAX_MUTATING_STEPS_ANY_MODE = Math.max(MAX_MUTATING_STEPS_PER_TURN, MAX_MUTATING_STEPS_FULL_AUTO);
/** AUTO may run a multi-target command unattended on at most this many servers (with canary + stop-on-failure). */
export const MAX_AUTO_MULTI_TARGETS = 5;
/** Absolute request limit. The installation may set a shorter ceiling for new grants and renewals. */
export const MAX_FULL_AUTO_TTL_MINUTES = 10_080;
/** The window when none is chosen (an API client): half a working day. */
export const DEFAULT_FULL_AUTO_TTL_MINUTES = 240;

/** The request schema and installation setting each validate their inputs before a grant. */
export function clampFullAutoTtlMinutes(requested: number | undefined, platformMax: number): number {
  return Math.max(5, Math.min(requested ?? DEFAULT_FULL_AUTO_TTL_MINUTES, platformMax, MAX_FULL_AUTO_TTL_MINUTES));
}

/** A second identical successful read round asks Full auto to finish in text. */
export const FULL_AUTO_IDENTICAL_READ_ROUNDS = 2;

/** How many changes one user turn may run automatically in `mode` (none outside AUTO / FULL_AUTO). */
export function maxMutatingStepsForMode(mode: AiAutomationMode): number {
  if (mode === "FULL_AUTO") return MAX_MUTATING_STEPS_FULL_AUTO;
  if (mode === "AUTO") return MAX_MUTATING_STEPS_PER_TURN;
  return 0;
}

/**
 * Tool rounds (model call, then its tools) one answer may take. Full auto works a job end to end — inspect, change,
 * restart, verify, fix what the check found — so it gets the room to finish instead of stopping to be continued.
 */
export function maxToolRoundsForMode(mode: AiAutomationMode): number {
  if (mode === "FULL_AUTO") return 25;
  if (mode === "AUTO") return 10;
  return 6;
}
