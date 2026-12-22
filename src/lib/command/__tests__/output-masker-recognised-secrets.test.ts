import { describe, expect, it } from "vitest";

import { maskSecretsOnly } from "../output-masker";

const HEX = "abcdef0123456789abcdef";

describe("secrets the output masker recognises", () => {
  it.each([
    ["a connection string without a user", "REDIS_URL=redis://:topsecretpw@10.0.0.5:6379/0", "REDIS_URL=redis://:[REDACTED]@10.0.0.5:6379/0"],
    ["a Stripe key", `charge with ${"sk_live"}_51Habcdefghijklmnop now`, "charge with [REDACTED_TOKEN] now"],
    ["a WordPress constant", "define( 'DB_PASSWORD', 'wp-secret-pw' );", "define( 'DB_PASSWORD', '[REDACTED]' );"],
    ["a WordPress salt with spaces in it", "define('AUTH_SALT', 'x7$ wp |phrase');", "define('AUTH_SALT', '[REDACTED]');"],
    ["several variables on one line", `Environment=API_TOKEN=${HEX} SMTP_PASS=mailpw99 PORT=3000`, "Environment=API_TOKEN=[REDACTED] SMTP_PASS=[REDACTED] PORT=3000"],
    ["a variable in YAML", "      JWT_KEY: abcdef123456", "      JWT_KEY: [REDACTED]"],
    ["what redis-cli CONFIG GET answers", "requirepass\nS3cretRedis", "requirepass\n[REDACTED]"],
    ["the same on a terminal", '1) "requirepass"\n2) "S3cretRedis"', '1) "requirepass"\n2) "[REDACTED]"'],
    ["a line of redis.conf", "requirepass foobared99", "requirepass [REDACTED]"],
    ["an option of a printed command line", "kubeadm join 10.0.0.1:6443 --token abcdef.0123456789abcdef", "kubeadm join 10.0.0.1:6443 --token [REDACTED]"],
    ["this platform's own API token", `token whr_${HEX}${HEX}`, "token [REDACTED_TOKEN]"],
    ["the credential of an Agent", `{"token":"vca_cm1_unified-${HEX}${HEX}"}`, '{"token":"[REDACTED_TOKEN]"}'],
  ])("hides %s", (_what, text, masked) => {
    expect(maskSecretsOnly(text)).toBe(masked);
  });

  it.each([
    "PWD=/root/app", "OLDPWD=/root", "PATH=/usr/bin:/bin", "KEY_TYPE=ed25519", "MAX_TOKENS=4096", "TOKEN_COUNT=12345", "--token-file /run/x", "--password-stdin",
    "primary key: id", "the password was changed", "PasswordAuthentication no", "tokens: 12345", "https://example.com:8080/path@x", "requirepass",
  ])("leaves %s as it is", (text) => {
    expect(maskSecretsOnly(text)).toBe(text);
  });
});
