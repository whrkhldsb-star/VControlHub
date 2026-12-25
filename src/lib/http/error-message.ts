import { ZodError } from "zod";
import { isAuthorizationError, isPrismaError } from "@/lib/errors/adapters";
import { ambientCopyLocale, ambientSchemaSentence } from "@/lib/i18n/ambient-locale";
import { systemRefusal } from "@/lib/i18n/system-refusal";

/**
 * Shared client/server helper for turning unknown catch values into a
 * user-facing string. Empty Error.message falls back so callers never show a
 * blank toast/banner.
 *
 * A database error is never product copy: its message carries the query
 * ("Invalid `prisma.sshKey.create()` invocation"), models, fields and SQL
 * codes. API routes already hide it (apiCatch); server actions showed it.
 * Neither is what a production build puts in place of a server error's
 * message (see isServerRedaction). What the host's own disk refused is said
 * in words for people (see systemRefusal).
 */
export function getErrorMessage(error: unknown, fallback: string): string {
  if (isPrismaError(error) || isServerRedaction(error)) return fallback;
  const refused = schemaIssueMessages(error);
  if (refused !== null) return refused || fallback;
  const disk = systemRefusal(error, ambientCopyLocale() ?? "en");
  if (disk) return disk;
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * "<what failed>: <why>" for a toast or a banner; only what failed when the reason is unknown or is not
 * product copy (see getErrorMessage). The colon is the one of the sentence's own script: "保存失败：权限不足",
 * "Save failed: permission denied" — a half-width colon after Chinese reads as another hand's.
 */
export function describeFailure(what: string, error: unknown): string {
  return withReason(what, getErrorMessage(error, ""));
}

function withReason(what: string, why: string): string {
  if (!why) return what;
  return `${what}${/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]$/.test(what) ? "：" : ": "}${why}`;
}

/** The same for an error whose own message may not be shown: only what the host's disk refused is named. */
export function describeInternalFailure(what: string, error: unknown): string {
  return withReason(what, systemRefusal(error, ambientCopyLocale() ?? "en") ?? "");
}

/** The sentence in the body of an API refusal: its `message`, else its `error`; "" when it has neither. */
export function refusalSentence(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const { message, error } = body as { message?: unknown; error?: unknown };
  for (const text of [message, error]) {
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return "";
}

/**
 * The same for a response taken as it comes (a download, a stream): asked for in raw mode, its refusal is not
 * thrown as an ApiError, and callers showed the status alone or the body itself. "" when the body is not an
 * answer of the app — a proxy in front of it, say — so that the caller words it.
 */
export async function readRefusal(response: Response): Promise<string> {
  return refusalSentence(await response.json().catch(() => null));
}

/**
 * What to show when a Server Action called from the browser threw instead of answering, with the `t` of the page:
 *  - nothing when it is the router's signal that the action redirected (the session ran out; the page is already
 *    on its way to the sign-in page, and the signal's own text is "NEXT_REDIRECT");
 *  - the refusal when the permission was taken away while the page was open: that check runs before the action's
 *    own error handling, and a production build keeps only the digest of what was thrown;
 *  - a sentence of ours for what the router throws when the call never reached the action — no answer at all
 *    (the browser's "Failed to fetch"), an action the server no longer has (the page is older than the server,
 *    and the dialog showed `Server Action "40c0…" was not found on the server. Read more: https://nextjs.org/…`),
 *    an answer it could not read (a reverse proxy's error page);
 *  - otherwise the reason when it is one a person can read, else `failed`.
 */
export function thrownActionMessage(error: unknown, t: (key: string) => string, failed: string): string {
  const { name, digest } = error instanceof Error ? (error as Error & { digest?: unknown }) : { name: undefined, digest: undefined };
  if (typeof digest === "string" && digest.startsWith(REDIRECT_SIGNAL)) return "";
  if (isAuthorizationError(error)) return t("common.noPermission");
  if (error instanceof TypeError) return t("common.networkError");
  if (name === UNRECOGNIZED_ACTION) return t("common.pageOutdated");
  if (error instanceof Error && error.message === UNREADABLE_ANSWER) return t("common.unreadableAnswer");
  return getErrorMessage(error, failed);
}

/** The name of the error next/navigation recognizes with `unstable_isUnrecognizedActionError`. */
const UNRECOGNIZED_ACTION = "UnrecognizedActionError";
/** The router's sentence for an answer that is not a Server Function's; the test holds it against the installed version. */
const UNREADABLE_ANSWER = "An unexpected response was received from the server.";

/** How `redirect()` of next/navigation marks what it throws; the test holds it against the installed version. */
const REDIRECT_SIGNAL = "NEXT_REDIRECT";

/**
 * A plain Error that carries a digest came through the framework: it is what the browser is handed for anything
 * thrown on the server, in a page render or in a Server Action. A production build puts a sentence of React's in
 * place of the message — "Minified React error #441; visit https://react.dev/errors/441 …" in the browser, "An
 * error occurred in the Server Components render. …" while rendering on the server — and keeps only the digest;
 * the real message is in the server log under it. The rename, move, delete and new-folder dialogs showed that
 * sentence. The router's own signals have the same shape, with "NEXT_REDIRECT" for a message.
 *
 * Our own errors keep their subclasses where they are thrown, so a refusal can still say what it refused.
 */
function isServerRedaction(error: unknown): boolean {
  return error instanceof Error && error.constructor === Error && "digest" in error && typeof error.digest === "string";
}

/**
 * A schema error's own message is the JSON dump of its issues, which is what the server form showed for a host
 * typed as a URL. The issues carry the sentences a person can read — written in English in the schema, and put
 * into the language in use here (i18n/schema-copy.ts). Zod 4 checks its error brand across library copies.
 */
function schemaIssueMessages(error: unknown): string | null {
  if (!(error instanceof ZodError)) return null;
  // The language of the request (a Server Action) or of the page; English where neither is known.
  const locale = ambientCopyLocale() ?? "en";
  const messages = error.issues
    .map((issue) => issue.message.trim())
    .filter(Boolean)
    .map((message) => ambientSchemaSentence(message, locale));
  return [...new Set(messages)].slice(0, 3).join(locale === "zh" ? "；" : "; ");
}
