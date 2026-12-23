/**
 * The budgets of the AI execution modes, as plain values: the server's rules (`./execution-mode`) and the page (the
 * Full auto dialog, the request schemas) read the same numbers. Nothing here imports the authorization or the risk
 * classifier, so the browser bundle can use it.
 */
import type { AiAutomationMode } from "@prisma/client";

/**
 * Automatic changes one user turn may make in AUTO and FULL_AUTO, so a model that runs in circles stops. An install, its
 * configuration, a restart, a deploy and the checks between them are one job: a smaller budget stopped it halfway to ask
 * for a confirmation nobody needed. An unknown spend counts as this much.
 */
export const MAX_MUTATING_STEPS_PER_TURN = 20;
/** Absolute request limit. The installation may set a shorter ceiling for new grants and renewals. */
export const MAX_FULL_AUTO_TTL_MINUTES = 10_080;
/**
 * The window when none is chosen, and the one the Full auto dialog preselects: the shortest offered, since Full auto
 * runs high-risk changes unasked. A longer one is a deliberate choice; the installation's ceiling is a setting of its own.
 */
export const DEFAULT_FULL_AUTO_TTL_MINUTES = 30;

/** The request schema and installation setting each validate their inputs before a grant. */
export function clampFullAutoTtlMinutes(requested: number | undefined, platformMax: number): number {
  return Math.max(5, Math.min(requested ?? DEFAULT_FULL_AUTO_TTL_MINUTES, platformMax, MAX_FULL_AUTO_TTL_MINUTES));
}

/** A second identical successful read round asks an automatic mode to finish in text. */
export const IDENTICAL_READ_ROUNDS = 2;

/** The modes that run changes without a card. */
export function isAutomaticMode(mode: AiAutomationMode | null | undefined): boolean {
  return mode === "AUTO" || mode === "FULL_AUTO";
}

/** How many changes one user turn may run automatically in `mode`. */
export function maxMutatingStepsForMode(mode: AiAutomationMode): number {
  return isAutomaticMode(mode) ? MAX_MUTATING_STEPS_PER_TURN : 0;
}

/**
 * Tool rounds (model call, then its tools) one answer may take. The automatic modes work a job end to end — inspect,
 * change, restart, verify, fix what the check found — so they get the room to finish instead of stopping to be continued.
 */
export function maxToolRoundsForMode(mode: AiAutomationMode): number {
  return isAutomaticMode(mode) ? 25 : 6;
}
