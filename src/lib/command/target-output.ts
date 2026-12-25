/**
 * Bounded, team-scoped, secret-masked tails of CommandTarget stdout/stderr.
 *
 * Extracted from src/lib/operation-task/service.ts so Operation Tasks,
 * GET /api/commands/[id], GET /api/ai/hosted-actions/[id], and AI hosted
 * outcome write-back all share one bounded, tenant-safe query path.
 *
 * A tail is never cut from raw output and handed on as is. Output is stored
 * unmasked when `command.maskOutputAtRest` is off (and was before that setting
 * existed), and a tail cut in SQL can begin just after `PASSWORD=` or inside a
 * private key whose BEGIN line it dropped: no masking rule recognises what is
 * left. So SQL returns a bounded window somewhat larger than the tail, whether
 * the window was cut, and whether the cut fell inside a private-key block; the
 * window is masked as a whole, its possibly-partial first run is dropped, and
 * only then is the tail taken. Memory stays bounded by the window size.
 */
import { Prisma } from "@prisma/client";
import { rawServerScope } from "@/lib/auth/team-scope";
import type { Permission, RoleKey } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { maskSecretsOnly } from "./output-masker";
import { localizePlatformNotices } from "./platform-notices";

export const COMMAND_OUTPUT_TAIL_CHARS = 1_024;
export const COMMAND_DETAIL_OUTPUT_TAIL_CHARS = 8_000;

/** Read beyond the tail so the dropped leading fragment rarely shortens it. */
const TAIL_WINDOW_CONTEXT_CHARS = 2_048;
/**
 * How far past the window start the private-key check looks: a BEGIN or END line
 * straddling the cut must be seen whole. Longer than any `-----BEGIN … PRIVATE KEY-----`.
 */
const KEY_MARKER_LOOKAHEAD_CHARS = 128;

export type OutputTail = {
  stdout: string | null;
  stderr: string | null;
  /** The stored stream holds more than the tail: its beginning was left out. */
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
};

export type OutputTailSessionScope = {
  userId: string;
  roles: RoleKey[];
  currentTeamId: string | null;
  permissions?: Permission[];
};

const REDACTED_PRIVATE_KEY = "[REDACTED PRIVATE KEY]";
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
/** Text a masking rule joins to the run after it: a secret's name, an assignment, an auth scheme. */
const JOINS_NEXT_RUN = /(?:[:=]|\b(?:Bearer|Basic|Token)|PASSWORD|PASSWD|SECRET|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|BOT_TOKEN|CLIENT_SECRET|Authorization)$/i;
const JOINER_WORDS = [
  "bearer", "basic", "token", "authorization",
  "password", "passwd", "secret", "api_key", "apikey",
  "access_key", "private_key", "auth_token", "bot_token", "client_secret",
];
const STARTS_WITH_ASSIGNMENT = /^\s*[:=]/;

function isJoinerWordSuffix(run: string): boolean {
  const lower = run.toLowerCase();
  return lower.length > 0 && JOINER_WORDS.some((word) => word.endsWith(lower));
}

function isSpace(code: number) {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0xa0 || code === 0xfeff || code === 0x2028 || code === 0x2029;
}

/** End of the next whitespace-delimited run at or after `from`. */
function endOfNextRun(text: string, from: number) {
  let index = from;
  while (index < text.length && isSpace(text.charCodeAt(index))) index++;
  while (index < text.length && !isSpace(text.charCodeAt(index))) index++;
  return index;
}

/**
 * A cut window starts at an arbitrary character, possibly inside a secret whose name lies before the cut, or inside
 * a joiner word such as `Bearer`/`Basic`/`Token` (leaving `earer <secret>`). Every masking rule's secret is a run
 * without whitespace, so the first run is dropped; if that dropped first run could be the tail of a joiner word, the
 * following run goes too; then, while the dropped text ends with something a rule joins to the next run (`PASSWORD`,
 * `=`, `Bearer`), or the rest starts with an assignment, that next run goes too.
 */
function dropLeadingFragment(text: string) {
  let index = endOfNextRun(text, 0);
  const firstRun = text.slice(0, index).trim();
  if (index < text.length && isJoinerWordSuffix(firstRun)) {
    index = endOfNextRun(text, index);
  }
  while (index < text.length) {
    const dropped = text.slice(Math.max(0, index - 64), index).trimEnd();
    if (!JOINS_NEXT_RUN.test(dropped) && !STARTS_WITH_ASSIGNMENT.test(text.slice(index, index + 64))) break;
    index = endOfNextRun(text, index);
  }
  return text.slice(index);
}

/**
 * The masked tail of one stream from the window SQL returned. `cut`: the stream was longer than the window.
 * `insideKey`: the cut fell inside a private-key block whose BEGIN line lies before the window.
 */
export function maskedTailFromWindow(window: string | null, cut: boolean, insideKey: boolean, maxChars: number): string | null {
  if (window === null) return null;
  let text = window;
  const firstEnd = cut ? PRIVATE_KEY_END.exec(text) : null;
  const firstBegin = cut ? PRIVATE_KEY_BEGIN.exec(text) : null;
  // When an END footer of a key started before the cut lands inside SQL's lookahead, SQL returns insideKey=false,
  // leaving the key's trailing base64 lines before that END footer. Any cut window whose first PEM marker is an END
  // footer started inside a key and must redact from index 0 through that footer.
  const orphanEnd = Boolean(firstEnd && (!firstBegin || firstEnd.index < firstBegin.index));
  const startsInsideKey = cut && (insideKey || orphanEnd);
  if (startsInsideKey) {
    text = REDACTED_PRIVATE_KEY + (firstEnd ? text.slice(firstEnd.index + firstEnd[0].length) : "");
  }
  let masked = maskSecretsOnly(text) ?? "";
  if (cut && !startsInsideKey) masked = dropLeadingFragment(masked);
  return masked.length > maxChars ? masked.slice(masked.length - maxChars) : masked;
}

/**
 * Window, cut flag and inside-key flag of one text column. The key check finds the last `PRIVATE KEY-----` before the
 * window (plus the lookahead) and reads the marker it closes: a BEGIN there means the block runs into the window. An
 * occurrence that is no marker at all counts as inside a key if any BEGIN precedes it, so an odd case redacts more,
 * never less.
 */
function streamWindow(column: Prisma.Sql, window: number) {
  return Prisma.sql`(
    SELECT right(v.txt, ${window}::int) AS tail,
           length(v.txt) > ${window}::int AS cut,
           CASE WHEN length(v.txt) <= ${window}::int THEN false ELSE (
             SELECT CASE
               WHEN m.pos = 0 THEN false
               WHEN reverse(substr(m.rp, m.pos + 16, 96)) ~ '-----BEGIN [A-Z0-9 ]*$' THEN true
               WHEN reverse(substr(m.rp, m.pos + 16, 96)) ~ '-----END [A-Z0-9 ]*$' THEN false
               ELSE strpos(m.rp, ' NIGEB-----') > 0
             END
             FROM (
               SELECT x.rp, strpos(x.rp, '-----YEK ETAVIRP') AS pos
               FROM (SELECT reverse(left(v.txt, least(length(v.txt), length(v.txt) - ${window}::int + ${KEY_MARKER_LOOKAHEAD_CHARS}::int))) AS rp) x
             ) m
           ) END AS inside_key
    FROM (SELECT coalesce(${column}, '') AS txt) v
  )`;
}

type TailRow = {
  id: string;
  stdout: string | null;
  stderr: string | null;
  stdout_cut?: boolean | null;
  stderr_cut?: boolean | null;
  stdout_inside_key?: boolean | null;
  stderr_inside_key?: boolean | null;
};

export async function fetchTargetOutputTails(
  ids: string[],
  session: OutputTailSessionScope,
  maxChars = COMMAND_OUTPUT_TAIL_CHARS,
): Promise<Map<string, OutputTail>> {
  const tails = new Map<string, OutputTail>();
  if (ids.length === 0) return tails;
  const window = maxChars + TAIL_WINDOW_CONTEXT_CHARS;
  try {
    const rows = await prisma.$queryRaw<TailRow[]>(
      Prisma.sql`
        SELECT t.id,
               o.tail AS stdout, o.cut AS stdout_cut, o.inside_key AS stdout_inside_key,
               e.tail AS stderr, e.cut AS stderr_cut, e.inside_key AS stderr_inside_key
        FROM command_targets t
        JOIN servers s ON s.id = t."serverId"
        JOIN command_requests r ON r.id = t."commandRequestId"
        CROSS JOIN LATERAL ${streamWindow(Prisma.sql`t.stdout`, window)} o
        CROSS JOIN LATERAL ${streamWindow(Prisma.sql`t.stderr`, window)} e
        WHERE t.id = ANY(${ids}::text[])
          AND s."teamId" IS NOT DISTINCT FROM r."teamId"
          AND (${rawServerScope(session, "canRead")})
      `,
    );
    const locale = await getServerLocale();
    for (const row of rows) {
      tails.set(row.id, {
        stdout: maskedTailFromWindow(row.stdout, row.stdout_cut === true, row.stdout_inside_key === true, maxChars),
        stderr: localizePlatformNotices(maskedTailFromWindow(row.stderr, row.stderr_cut === true, row.stderr_inside_key === true, maxChars), locale),
        // Cut in SQL, or an uncut window that still holds more than the tail.
        stdoutTruncated: row.stdout_cut === true || (row.stdout?.length ?? 0) > maxChars,
        stderrTruncated: row.stderr_cut === true || (row.stderr?.length ?? 0) > maxChars,
      });
    }
  } catch {
    // Preview enrichment only — never fail the caller over a raw read mismatch.
  }
  return tails;
}
