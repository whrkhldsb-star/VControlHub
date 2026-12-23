/**
 * What filed a command for its requester when they were not the one at the keyboard: the API token it came through,
 * the assistant, a schedule, a playbook. Told after the requester's name wherever a command is listed (the task
 * centre's row, the approval centre's card, the command's details), from what the request stores: its origin and the
 * API token of its submission (`policyEvidence.apiToken`, read by `readCommandApiToken`). Pure, browser-safe.
 */
import type { CommandApiToken } from "./policy-evidence";

/**
 * Where a command can come from, in the order the approval centre and the task centre offer them as a filter. The
 * values are the stored `CommandOrigin`s; an address carries them in lower case (`?source=api`).
 */
export const COMMAND_ORIGIN_FILTERS = [
  "USER_UI", "AI_CHAT", "AI_AUTOMATION", "DEPLOYMENT", "DEPLOYMENT_ROLLBACK", "SCHEDULED_TASK", "PLAYBOOK", "API",
] as const;
export type CommandOriginFilter = (typeof COMMAND_ORIGIN_FILTERS)[number];

/** A filter value from an address or a query, in either case; null when it names no origin. */
export function parseCommandOriginFilter(value: string | null | undefined): CommandOriginFilter | null {
  const upper = value?.trim().toUpperCase();
  return COMMAND_ORIGIN_FILTERS.find((origin) => origin === upper) ?? null;
}

/** One phrase in the reader's dictionary: its key and the values it names. */
export type FiledThroughPhrase = { key: string; values?: Record<string, string> };

/**
 * The phrases, in the order they are said. A command its requester typed on the website has none. A token is named
 * by its name; `room: "full"` adds the hint the token page shows (`whr_Rh0o…cPEM14`) where a line has room for it.
 * The assistant working through a token says both. A request filed through the API before its token was recorded
 * says only that it came through the API.
 */
export function commandFiledThrough(
  request: { origin?: string | null; apiToken?: CommandApiToken | null },
  room: "brief" | "full",
): FiledThroughPhrase[] {
  const origin = request.origin ?? "USER_UI";
  const phrases: FiledThroughPhrase[] = [];
  if (origin !== "USER_UI" && origin !== "API") phrases.push({ key: `requestsPage.origin.${origin}` });
  const token = request.apiToken;
  if (token) {
    phrases.push(room === "full"
      ? { key: "requestsPage.card.viaToken", values: { name: token.name, hint: token.hint } }
      : { key: "requestsPage.card.viaTokenName", values: { name: token.name } });
  } else if (origin === "API") {
    phrases.push({ key: "requestsPage.card.viaApi" });
  }
  return phrases;
}

/** The phrases as one line in the reader's language ("经令牌 r7 夜间代理"), empty when there are none. */
export function sayFiledThrough(phrases: readonly FiledThroughPhrase[], say: (key: string, values?: Record<string, string>) => string) {
  return phrases.map((phrase) => say(phrase.key, phrase.values)).join(" · ");
}
