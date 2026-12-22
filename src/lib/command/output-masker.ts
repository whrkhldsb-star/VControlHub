/**
 * Free-text secret masker and length bounder for remote command output returned
 * via GET /api/commands/[id], GET /api/ai/hosted-actions/[id], and AI tool
 * result write-back.
 *
 * Pure, dependency-free. Masks common tokens, private keys, basic-auth URLs,
 * and key=value secret assignments before returning or forwarding command output.
 */

const DEFAULT_MAX_OUTPUT_CHARS = 8_000;

/*
 * Every step runs synchronously on the hub's event loop over remote output a
 * tenant controls (256 KiB per SSH target by default, 8 MiB per Agent result),
 * and again on every read. Each step must therefore stay linear in the input.
 * Two former patterns were quadratic and are implemented as scans below:
 *   - PEM blocks: `-----BEGIN … PRIVATE KEY-----[\s\S]*?-----END …` rescanned to
 *     the end of the text for every header without an END (256 KiB: 1.5 s,
 *     8 MiB: tens of minutes).
 *   - URL credentials: `\b[a-z][a-z0-9+.-]*://…` restarted at every word
 *     boundary inside a dotted/dashed run (minified JS, `a.b.c…`): 120 KB took 14 s.
 * Both scans produce exactly what the former regular expressions produced.
 */

const PEM_PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

/** PEM private key blocks (multiline): each BEGIN header through the nearest END footer (or EOF if truncated). */
function redactPrivateKeyBlocks(text: string): string {
  let out = "";
  let last = 0;
  for (;;) {
    PEM_PRIVATE_KEY_BEGIN.lastIndex = last;
    const begin = PEM_PRIVATE_KEY_BEGIN.exec(text);
    if (!begin) break;
    PEM_PRIVATE_KEY_END.lastIndex = begin.index + begin[0].length;
    const end = PEM_PRIVATE_KEY_END.exec(text);
    out += text.slice(last, begin.index) + "[REDACTED PRIVATE KEY]";
    // If truncated before its footer (e.g. executor output cap), redact through EOF
    // in O(n) so key body material is never persisted at rest.
    if (!end) return out;
    last = end.index + end[0].length;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** `[A-Za-z0-9+.-]`: the characters of a URL scheme. */
function isUrlSchemeChar(code: number) {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39)
    || code === 0x2b || code === 0x2e || code === 0x2d;
}

function isAsciiLetter(code: number) {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
}

/** `\w` without the `u` flag: `[A-Za-z0-9_]`. */
function isWordChar(code: number) {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39) || code === 0x5f;
}

/** Whether `\b[a-z][a-z0-9+.-]*` (case-insensitive) can match ending right before `end`, starting at or after `floor`. */
function hasUrlSchemeBefore(text: string, end: number, floor: number) {
  for (let i = end - 1; i >= floor; i--) {
    const code = text.charCodeAt(i);
    if (!isUrlSchemeChar(code)) return false;
    if (isAsciiLetter(code) && (i === 0 || !isWordChar(text.charCodeAt(i - 1)))) return true;
  }
  return false;
}

/** After `://`: the user (Redis takes none), a colon, the password (captured) and the `@`. */
const URL_CREDENTIALS_TAIL = /[^/\s:@]*:([^/\s@]+)@/y;

/** URLs with embedded credentials (postgres://user:pass@host, https://user:pass@host): the password is redacted. */
function redactUrlCredentials(text: string): string {
  let out = "";
  let last = 0;
  let from = 0;
  for (let separator = text.indexOf("://"); separator !== -1; separator = text.indexOf("://", from)) {
    from = separator + 3;
    if (!hasUrlSchemeBefore(text, separator, last)) continue;
    URL_CREDENTIALS_TAIL.lastIndex = from;
    const tail = URL_CREDENTIALS_TAIL.exec(text);
    if (!tail) continue;
    const at = URL_CREDENTIALS_TAIL.lastIndex - 1;
    out += text.slice(last, at - tail[1]!.length) + "[REDACTED]@";
    last = from = at + 1;
  }
  return last === 0 ? text : out + text.slice(last);
}

const SECRET_STEPS: Array<(text: string) => string> = [
  // PEM private key blocks (multiline)
  redactPrivateKeyBlocks,
  // Authorization headers / Bearer tokens
  (text) => text.replace(/(\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s'",;]+/gi, "$1[REDACTED]"),
  (text) => text.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, "$1[REDACTED]"),
  // Tokens told by how they begin: OpenAI, Anthropic, GitHub, GitLab, AWS, Slack, Stripe, Google, npm, Docker, Hugging
  // Face, a Docker swarm, and this platform's own API and Agent tokens.
  (text) => text.replace(
    /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|AIza[A-Za-z0-9_-]{30,}|npm_[A-Za-z0-9]{30,}|dckr_pat_[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{30,}|SWMTKN-1-[a-z0-9-]{20,}|(?:whr|vca)_[A-Za-z0-9_-]{20,})\b/g,
    "[REDACTED_TOKEN]",
  ),
  // URLs with embedded credentials (postgres://user:pass@host, https://user:pass@host)
  redactUrlCredentials,
  // Env / config assignments like PASSWORD=..., API_KEY=..., SECRET_TOKEN=...
  (text) => text.replace(
    /(\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|SECRET_TOKEN|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|BOT_TOKEN|CLIENT_SECRET)\s*[:=]\s*["']?)([^\s'"`,;]{4,})(["']?)/gi,
    "$1[REDACTED]$3",
  ),
  // The same for shorter names, where only capitals tell a variable from prose: SMTP_PASS=…, STRIPE_KEY=…, several of
  // them on one line as `systemctl show -p Environment` prints them. PWD and OLDPWD are folders.
  (text) => text.replace(
    /(\b(?:[A-Z0-9_]*_(?:PASS|PWD|TOKEN|KEY|CREDENTIALS?|SALT|DSN)|PASS|TOKEN)=["']?|^[ \t]*[A-Z0-9_]*_(?:PASS|PWD|TOKEN|KEY|SALT|DSN):[ \t]+["']?)(?!\[REDACTED)([^\s'"`,;]{4,})/gm,
    "$1[REDACTED]",
  ),
  // define( 'DB_PASSWORD', '…' ) and its like
  (text) => text.replace(/(['"]\w{0,60}(?:PASSWORD|SECRET|TOKEN|_KEY|_SALT)['"]\s{0,8},\s{0,8}(['"]))(?!\[REDACTED)[^'"\n]{4,}(?=\2)/gi, "$1[REDACTED]"),
  // Options of a command line another program shows: kubeadm join --token …, ps aux
  (text) => text.replace(/((?:^|\s)--(?:token|password|passwd|secret|api-key|access-key|secret-key|requirepass)[ =]["']?)(?!\[REDACTED|-)([^\s'"]{4,})/gim, "$1[REDACTED]"),
  // Redis names the setting on one line and gives its value on the next, or beside it.
  (text) => text.replace(/(\b(?:requirepass|masterauth)["']?(?:[ \t]+|[ \t]*\r?\n[ \t]*(?:\d+\)[ \t]+)?)["']?)(?!\[REDACTED)([^\s"']{4,})/g, "$1[REDACTED]"),
];

/**
 * Mask secret patterns WITHOUT truncating the string.
 *
 * Used at rest (command_targets / server_agent_jobs) so long deploy logs and
 * structured trailers (e.g. `VCH_CONFIG_RESULT`) are preserved while secrets
 * are scrubbed before hitting PostgreSQL.
 */
export function maskSecretsOnly(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (!raw) return "";
  let masked = raw;
  for (const step of SECRET_STEPS) {
    masked = step(masked);
  }
  return masked;
}

/** Share of a truncated output kept from its start; the rest of the budget goes to its end. */
const TRUNCATION_HEAD_SHARE = 0.4;

/**
 * Bound a text to `maxChars` as HEAD + an explicit marker + TAIL.
 *
 * A long command output used to be cut to its first `maxChars` characters for the model while the operator's live
 * panel showed its last ones: the model never saw the trailing error lines the operator was looking at. Both now
 * keep the start (what ran, the first messages) and the end (the outcome, the error), and say how much is missing
 * between them. The cut never splits a surrogate pair. Linear in the input.
 */
export function truncateHeadTail(text: string, maxChars = DEFAULT_MAX_OUTPUT_CHARS): string {
  const limit = Math.max(2, Math.floor(maxChars));
  if (text.length <= limit) return text;
  let headLength = Math.max(1, Math.floor(limit * TRUNCATION_HEAD_SHARE));
  let tailStart = text.length - (limit - headLength);
  // Never cut between the two halves of a surrogate pair.
  const isHigh = (index: number) => { const code = text.charCodeAt(index); return code >= 0xd800 && code <= 0xdbff; };
  if (isHigh(headLength - 1)) headLength -= 1;
  if (isHigh(tailStart - 1)) tailStart += 1;
  const omitted = tailStart - headLength;
  return `${text.slice(0, headLength)}\n… [truncated ${omitted} chars] …\n${text.slice(tailStart)}`;
}

export function maskCommandOutput(
  raw: string | null | undefined,
  maxChars = DEFAULT_MAX_OUTPUT_CHARS,
): string | null {
  const masked = maskSecretsOnly(raw);
  if (masked === null || masked === "") return masked;
  return truncateHeadTail(masked, maxChars);
}
