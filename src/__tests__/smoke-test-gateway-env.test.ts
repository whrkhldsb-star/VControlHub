import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("Round 2 Half-B: ITSM & Telegram outbound hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards non-secret SSH gateway probe env across runuser in smoke-test.sh", () => {
    const smoke = readFileSync("deploy/smoke-test.sh", "utf8");
    // The shared probe passes SSH_WS_HOST, SSH_WS_PORT and SSH_WS_ALLOWED_ORIGINS explicitly, also across runuser.
    expect(smoke).toContain('check "SSH gateway WebSocket routing and authentication" run_ssh_gateway_probe "${SMOKE_APP_DIR}" "${APP_USER:-vcontrolhub}" "${probe_env[@]}"');
    const common = readFileSync("deploy/lib/common.sh", "utf8");
    expect(common).toContain('SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}"');
    expect(common).toContain('runuser -u "${user}" -- "${probe[@]}"');
    expect(smoke).not.toMatch(/runuser -u[^\n]*-- node "\$\{SMOKE_APP_DIR\}\/scripts\/check-ssh-gateway\.mjs"/);
  });
});
