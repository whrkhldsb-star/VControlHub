/**
 * Output masker ReDoS: maskSecretsOnly runs synchronously on the hub's event loop over remote command output that
 * a tenant controls (256 KiB per SSH target by default, 8 MiB per Agent result) — at rest on every result and again
 * on every read. Two of its patterns were quadratic: the PEM block pattern rescanned to the end of the text for each
 * `BEGIN … PRIVATE KEY` header without a footer, and the URL-credentials pattern restarted its scheme scan at every
 * word boundary of a dotted/dashed run (`a.b.c…`, minified JS). 120 KB of `a.` blocked the process for ~14 s.
 */
import { describe, expect, it } from "vitest";

import { maskCommandOutput, maskSecretsOnly } from "@/lib/command/output-masker";

/** The masker as one regular expression per step: what the scans for key blocks and addresses must agree with. */
const PLAIN_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED PRIVATE KEY]"],
  [/(\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s'",;]+/gi, "$1[REDACTED]"],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, "$1[REDACTED]"],
  [/\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|AIza[A-Za-z0-9_-]{30,}|npm_[A-Za-z0-9]{30,}|dckr_pat_[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{30,}|SWMTKN-1-[a-z0-9-]{20,}|(?:whr|vca)_[A-Za-z0-9_-]{20,})\b/g, "[REDACTED_TOKEN]"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)[^/\s@]+(@)/gi, "$1[REDACTED]$2"],
  [/(\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|SECRET_TOKEN|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|BOT_TOKEN|CLIENT_SECRET)\s*[:=]\s*["']?)([^\s'"`,;]{4,})(["']?)/gi, "$1[REDACTED]$3"],
  [/(\b(?:[A-Z0-9_]*_(?:PASS|PWD|TOKEN|KEY|CREDENTIALS?|SALT|DSN)|PASS|TOKEN)=["']?|^[ \t]*[A-Z0-9_]*_(?:PASS|PWD|TOKEN|KEY|SALT|DSN):[ \t]+["']?)(?!\[REDACTED)([^\s'"`,;]{4,})/gm, "$1[REDACTED]"],
  [/(['"]\w{0,60}(?:PASSWORD|SECRET|TOKEN|_KEY|_SALT)['"]\s{0,8},\s{0,8}(['"]))(?!\[REDACTED)[^'"\n]{4,}(?=\2)/gi, "$1[REDACTED]"],
  [/((?:^|\s)--(?:token|password|passwd|secret|api-key|access-key|secret-key|requirepass)[ =]["']?)(?!\[REDACTED|-)([^\s'"]{4,})/gim, "$1[REDACTED]"],
  [/(\b(?:requirepass|masterauth)["']?(?:[ \t]+|[ \t]*\r?\n[ \t]*(?:\d+\)[ \t]+)?)["']?)(?!\[REDACTED)([^\s"']{4,})/g, "$1[REDACTED]"],
];

function plainMask(raw: string) {
  let masked = raw;
  for (const [pattern, replacement] of PLAIN_PATTERNS) masked = masked.replace(pattern, replacement);
  return masked;
}

function timed(run: () => void) {
  const started = performance.now();
  run();
  return performance.now() - started;
}

/** Deterministic PRNG so a failing case can be reproduced. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const FRAGMENTS = [
  "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----END PRIVATE KEY-----", "-----END RSA PRIVATE KEY-----",
  "-----BEGIN CERTIFICATE-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "\n", " ", "\t", ".", "-", "+", "_", ":", "/", "//", "://", "@", "'", "\"", ",", ";", "=",
  "a", "B", "1", "http", "HTTPS", "postgres", "mongodb+srv", "svn+ssh", "user", "pass", "host", "x.y", "\u00a0", "é",
  "Authorization: Bearer ", "Proxy-Authorization: Basic ", "Bearer ", "abcdefghijklmnopqrstuvwxyz", "sk-proj-", "ghp_", "AKIA",
  "xoxb-", "PASSWORD=", "db_password: ", "API_KEY=\"", "SECRET", "token", "SMTP_PASS=", "A_KEY: ", "'DB_PASSWORD', '", "--token ", "requirepass", "sk_live_",
];

describe("command output masker (ReDoS fix)", () => {
  it("masks exactly what one pattern per step masks", () => {
    const cases = [
      "postgres://admin:hunter2@db.internal:5432/app",
      "see https://user:p%40ss@example.com/x and ftp://u:v@h",
      "mongodb+srv://root:s3cret@cluster0.example.net/db",
      "prefix.https://user:pw@host",
      "_http://user:pw@host",
      "1http://user:pw@host",
      "a://u:p@b://x:y@h",
      "http://user@host:8080/path",
      "http://user:pass/word@host",
      "HTTP://User:Pass@Host",
      "x://:p@h y://u:@h z://u:p:q@h",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\ntrailer",
      "-----BEGIN PRIVATE KEY-----\nA\n-----BEGIN PRIVATE KEY-----\nB\n-----END PRIVATE KEY-----\nC\n-----END PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\nno footer here",
      "-----BEGIN PRIVATE KEY----------END PRIVATE KEY-----",
      "Authorization: Bearer abcdefghijklmnopqrstuv\nDB_PASSWORD=correct-horse API_KEY='xyz12345'",
      "export AWS key AKIAABCDEFGHIJKLMNOP and ghp_abcdefghijklmnopqrstuvwxyz",
      "",
    ];
    for (const input of cases) expect(maskSecretsOnly(input), input).toBe(plainMask(input));

    const random = rng(0x5eed);
    for (let round = 0; round < 3000; round++) {
      const parts: string[] = [];
      const count = 1 + Math.floor(random() * 24);
      for (let i = 0; i < count; i++) parts.push(FRAGMENTS[Math.floor(random() * FRAGMENTS.length)]!);
      const input = parts.join("");
      expect(maskSecretsOnly(input), JSON.stringify(input)).toBe(plainMask(input));
    }
  });

  it("keeps redacting the secrets the masker exists for", () => {
    expect(maskSecretsOnly("postgres://admin:hunter2@db:5432/app")).toBe("postgres://admin:[REDACTED]@db:5432/app");
    expect(maskSecretsOnly("x.mongodb+srv://root:s3cret@c0/db")).toBe("x.mongodb+srv://root:[REDACTED]@c0/db");
    expect(maskSecretsOnly("k:\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3Blbn\n-----END OPENSSH PRIVATE KEY-----\n"))
      .toBe("k:\n[REDACTED PRIVATE KEY]\n");
  });

  it("stays linear on adversarial PEM headers without a footer", () => {
    const output = "-----BEGIN PRIVATE KEY-----\n".repeat(Math.ceil((1024 * 1024) / 28));
    // The former pattern needed ~1.5 s for 256 KiB and grew quadratically (~25 s for this 1 MiB input).
    // Unmatched BEGIN headers are also redacted through EOF so truncated keys never leak at rest.
    expect(timed(() => expect(maskSecretsOnly(output)).toBe("[REDACTED PRIVATE KEY]"))).toBeLessThan(2_000);
  });

  it("stays linear on long dotted and dashed runs (minified JS, version strings)", () => {
    for (const unit of ["a.", "sk-", "xoxb-", "A_", "_KEY", "A_KEY=", " A_", "'A", "'A_KEY', '", "--token ", "requirepass ", "requirepass\n", "x://:", "sk_live_", "\n A_"]) {
      const output = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      // The former URL pattern took ~14 s for 120 KB of "a."; this is 1 MiB.
      expect(timed(() => maskSecretsOnly(output)), JSON.stringify(unit)).toBeLessThan(2_000);
    }
    const tokens = "a.".repeat(512 * 1024) + " postgres://u:p@h";
    expect(maskCommandOutput(tokens, 64)).toContain("[truncated");
    expect(maskSecretsOnly(tokens)!.endsWith("postgres://u:[REDACTED]@h")).toBe(true);
  });
});
