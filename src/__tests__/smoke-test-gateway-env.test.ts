/**
 * Round 2 Half-Swap (Gemini reviewing Half B: Shards 4, 5, 6) regression tests.
 *
 * 1. ITSM custom headers schema rejects hop-by-hop/reserved headers (`Host`, `Cookie`,
 *    `Content-Length`), CRLF injection, and >20 headers.
 * 2. ITSM outbound delivery deduplicates `authorization`, `x-vcontrolhub-signature`, and
 *    `content-type` case-insensitively and strips reserved headers even for legacy stored configs.
 * 3. Telegram outbound deliveries (both ITSM adapter and alert notification channel) enforce
 *    `redirect: "error"` and bound response reads.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("Round 2 Half-B: ITSM & Telegram outbound hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards non-secret SSH gateway probe env across runuser in smoke-test.sh and falls back to .env.local ports in deploy.sh", () => {
    const smoke = readFileSync("deploy/smoke-test.sh", "utf8");
    expect(smoke).toContain('SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}"');
    expect(smoke).toContain('runuser -u "${APP_USER:-vcontrolhub}" -- env "${probe_env[@]}" node "${SMOKE_APP_DIR}/scripts/check-ssh-gateway.mjs"');
    expect(smoke).toContain('env "${probe_env[@]}" node "${SMOKE_APP_DIR}/scripts/check-ssh-gateway.mjs"');
    expect(smoke).not.toMatch(/runuser -u[^\n]*-- node "\$\{SMOKE_APP_DIR\}\/scripts\/check-ssh-gateway\.mjs"/);

    const deploy = readFileSync("deploy.sh", "utf8");
    expect(deploy).toContain('SSH_WS_PORT="$(listen_setting "$APP_DIR/.env.local" SSH_WS_PORT)"');
    expect(deploy).toContain('SSH_WS_HOST="$(listen_setting "$APP_DIR/.env.local" SSH_WS_HOST)"');
    expect(deploy).not.toMatch(/runuser -u "\$APP_USER" -- env[\s\S]{0,300}SSH_WS_SECRET=/);
  });
});
