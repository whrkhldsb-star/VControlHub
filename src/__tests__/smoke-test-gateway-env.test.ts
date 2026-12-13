import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("Round 2 Half-B: ITSM & Telegram outbound hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards non-secret SSH gateway probe env across runuser in smoke-test.sh and falls back to .env.local ports in deploy.sh", () => {
    const smoke = readFileSync("deploy/smoke-test.sh", "utf8");
    // The shared probe passes SSH_WS_HOST, SSH_WS_PORT and SSH_WS_ALLOWED_ORIGINS explicitly, also across runuser.
    expect(smoke).toContain('check "SSH gateway WebSocket routing and authentication" run_ssh_gateway_probe "${SMOKE_APP_DIR}" "${APP_USER:-vcontrolhub}" "${probe_env[@]}"');
    const common = readFileSync("deploy/lib/common.sh", "utf8");
    expect(common).toContain('SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}"');
    expect(common).toContain('runuser -u "${user}" -- "${probe[@]}"');
    expect(smoke).not.toMatch(/runuser -u[^\n]*-- node "\$\{SMOKE_APP_DIR\}\/scripts\/check-ssh-gateway\.mjs"/);

    const deploy = readFileSync("deploy.sh", "utf8");
    expect(deploy).toContain('SSH_WS_PORT="$(listen_setting "$APP_DIR/.env.local" SSH_WS_PORT)"');
    expect(deploy).toContain('SSH_WS_HOST="$(listen_setting "$APP_DIR/.env.local" SSH_WS_HOST)"');
    expect(deploy).not.toMatch(/runuser -u "\$APP_USER" -- env[\s\S]{0,300}SSH_WS_SECRET=/);
  });
});
