import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    provider: vi.fn(),
    currentSettings: vi.fn(),
    getAllSettingsMasked: vi.fn(),
    setManySettings: vi.fn(),
    isValidSettingKey: vi.fn(),
    getSetting: vi.fn(),
    transaction: vi.fn(),
    auditUserAction: vi.fn(),
    checkTurnstileSecret: vi.fn(async () => null as "invalid-secret" | null),
    verifyTurnstileProbe: vi.fn(async () => ({ ok: true }) as { ok: true } | { ok: false; reason: "missing" | "rejected" | "unreachable"; codes?: string }),
  },
}));

vi.mock("@/lib/db", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/db")>()), prisma: { aiProvider: { findFirst: mocks.provider }, setting: { findMany: mocks.currentSettings }, $transaction: mocks.transaction } }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/settings/service", () => ({
  getAllSettingsMasked: mocks.getAllSettingsMasked,
  setManySettings: mocks.setManySettings,
  isValidSettingKey: mocks.isValidSettingKey,
  getSetting: mocks.getSetting,
}));
vi.mock("@/lib/settings/schema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/schema")>();
  return {
    ...actual,
    MASKED_VALUE: "***",
  };
});
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/settings/turnstile-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/turnstile-client")>()),
  checkTurnstileSecret: mocks.checkTurnstileSecret,
}));
vi.mock("@/lib/auth/turnstile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/turnstile")>()),
  verifyTurnstileProbe: mocks.verifyTurnstileProbe,
}));
vi.mock("@/lib/http/rate-limit-presets", async (original) => ({ ...await original<typeof import("@/lib/http/rate-limit-presets")>(), withRateLimit: async () => ({ allowed: true }) }));

const route = await import("../route");

describe("/api/settings audit coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session: { userId: "u1", username: "alice", user: { id: "u1" }, currentTeamId: null } });
    mocks.getAllSettingsMasked.mockResolvedValue({});
    mocks.isValidSettingKey.mockImplementation((key: string) => [
      "platform.name",
      "platform.logo",
      "session.timeout",
      "password.minLength",
      "password.requireUppercase",
      "smtp.port",
      "smtp.from",
      "smtp.pass",
      "runtime.commandExecutionTimeoutMs",
      "runtime.sshIdleTimeoutSec",
      "runtime.operationTaskListLimit",
      "runtime.aiProviderListLimit",
      "runtime.aiConversationListLimit",
      "security.loginLockoutMinutes",
      "security.sshEnforceHostKeyPin",
      "rdp.webpImages",
      "security.turnstileSiteKey",
      "security.turnstileSecretKey",
      "telegram.enabled",
      "telegram.chatId",
      "sync.targetAuthDefault",
    ].includes(key));
    mocks.getSetting.mockResolvedValue("");
    mocks.setManySettings.mockResolvedValue(undefined);
  });

  it("restricts, validates and audits the platform Full Auto duration ceiling", async () => {
    mocks.isValidSettingKey.mockReturnValue(true);
    const key = "ai.maxFullAutoTtlMinutes";
    const patch = (value: string) => route.PATCH(new Request("http://local/api/settings", { method: "PATCH", body: JSON.stringify({ [key]: value }) }));
    mocks.requireApiPermission.mockResolvedValue({ session: { userId: "cust", roles: [], currentTeamId: "team" } });
    expect((await patch("60")).status).toBe(403);
    mocks.requireApiPermission.mockResolvedValue({ session: { userId: "admin", roles: ["admin"], currentTeamId: null } });
    for (const invalid of ["4", "10081", "5.5", "", "NaN"]) expect((await patch(invalid)).status).toBe(400);
    expect(mocks.setManySettings).not.toHaveBeenCalled();
    mocks.getSetting.mockResolvedValue("240");
    expect((await patch("060")).status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([{ key, value: "60" }], "admin");
    expect(mocks.auditUserAction).toHaveBeenCalledWith("admin", "settings.update", { keys: [key], count: 1, changes: { [key]: { before: "240", after: "60" } } }, undefined, null);
  });

  it("rejects malformed explicit offsite settings atomically and stores canonical valid fields only", async () => {
    mocks.isValidSettingKey.mockReturnValue(true);
    const patch = (data: Record<string, string>) => route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH", headers: { "x-forwarded-for": "192.0.2.8" }, body: JSON.stringify(data),
    }));
    for (const bad of ["", "nope", "12.3", "0", "3651"]) {
      expect((await patch({ "offsite.retentionDays": bad, "platform.name": "changed" })).status).toBe(400);
    }
    const refused = await patch({ "offsite.dailyWindowHour": "24", "offsite.retentionDays": "12.3" });
    expect((await refused.json()).details).toEqual(["“Offsite backup (S3-compatible) · Daily push window (hour)” must be between 0 and 23", "“Offsite backup (S3-compatible) · Retention days” must be a number"]);
    expect((await patch({ "offsite.enabled": "off" })).status).toBe(400);
    expect(mocks.setManySettings).not.toHaveBeenCalled();
    expect((await patch({ "offsite.retentionDays": " 0365 ", "offsite.pathPrefix": "archive", "offsite.enabled": "1" })).status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([
      { key: "offsite.retentionDays", value: "365" }, { key: "offsite.pathPrefix", value: "archive/" }, { key: "offsite.enabled", value: "true" },
    ], "u1");
  });

  it("audits changed setting keys without leaking secret values", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        "platform.name": "控制台",
        "smtp.pass": "super-secret-session-value-that-must-not-leak",
      }),
    }));
    const payload = await response.clone().json().catch(() => null);

    expect(response.status, JSON.stringify(payload)).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([
      { key: "platform.name", value: "控制台" },
      { key: "smtp.pass", value: "super-secret-session-value-that-must-not-leak" },
    ], "u1");
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "settings.update", {
      keys: ["platform.name", "smtp.pass"],
      count: 2,
    }, undefined, null);
    expect(JSON.stringify(mocks.auditUserAction.mock.calls)).not.toContain("super-secret-session-value-that-must-not-leak");
    expect(JSON.stringify(mocks.auditUserAction.mock.calls)).not.toContain("控制台");

    mocks.auditUserAction.mockClear();
    mocks.requireApiPermission.mockResolvedValueOnce({
      session: { userId: "u_scoped_audit", username: "alice", user: { id: "u_scoped_audit" }, currentTeamId: "team_customer_a" },
    });
    const scopedRes = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.99" },
      body: JSON.stringify({ "platform.name": "GlobalName" }),
    }));
    expect(scopedRes.status).toBe(200);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u_scoped_audit", "settings.update", {
      keys: ["platform.name"],
      count: 1,
    }, undefined, null);
  });

  it("requires an owned, enabled provider and an active administrator for a general AI Ops settings write", async () => {
    mocks.requireApiPermission.mockResolvedValue({ session: { userId: "u1", roles: ["admin"] } });
    mocks.isValidSettingKey.mockReturnValue(true);
    mocks.provider.mockResolvedValue(null);
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH", body: JSON.stringify({ "ai.ops.provider": "foreign", "platform.name": "pending" }),
    }));
    expect(response.status).toBe(400);
    expect(mocks.provider).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      id: "foreign", createdBy: "u1", enabled: true,
      creator: { status: "ACTIVE", mustChangePassword: false, roles: { some: { role: { key: "admin" } } } },
    }) }));
    expect(mocks.setManySettings).not.toHaveBeenCalled();
  });

  it("reauthorizes an explicitly resubmitted provider whose imported selection has no local approval", async () => {
    mocks.requireApiPermission.mockResolvedValue({ session: { userId: "u1", roles: ["admin"] } });
    mocks.isValidSettingKey.mockReturnValue(true);
    mocks.getSetting.mockResolvedValue("local-ai");
    mocks.currentSettings.mockResolvedValue([{ key: "ai.ops.provider", value: "local-ai" }]);
    mocks.provider.mockResolvedValue({ id: "local-ai", createdBy: "u1", type: "OPENAI", baseUrl: "https://ai.test", defaultModel: "model" });
    const res = await route.PATCH(new Request("http://local/api/settings", { method: "PATCH", body: JSON.stringify({ "ai.ops.provider": "local-ai", reauthorizeProvider: true }) }));
    expect(res.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([
      { key: "ai.ops.provider", value: "local-ai" }, { key: "ai.ops.providerBinding", value: expect.stringContaining("local-ai") },
    ], "u1");
  });

  it("keeps a secret sent back as the *** sentinel and clears one sent empty", async () => {
    const patch = (body: Record<string, string>) => route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));

    expect((await patch({ "platform.name": "控制台", "smtp.pass": "***" })).status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenLastCalledWith([{ key: "platform.name", value: "控制台" }], "u1");

    expect((await patch({ "smtp.pass": "" })).status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenLastCalledWith([{ key: "smtp.pass", value: "" }], "u1");

    expect((await patch({ "smtp.pass": "new-secret" })).status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenLastCalledWith([{ key: "smtp.pass", value: "new-secret" }], "u1");
  });

  it("saves *** as a real value for keys that are never masked", async () => {
    const patch = (body: Record<string, string>) => route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));

    expect((await patch({ "platform.name": "***" })).status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenLastCalledWith([{ key: "platform.name", value: "***" }], "u1");
    expect(mocks.auditUserAction).toHaveBeenLastCalledWith("u1", "settings.update", { keys: ["platform.name"], count: 1 }, undefined, null);

    // Mixed with a kept secret: only the secret's sentinel is dropped.
    expect((await patch({ "platform.name": "***", "smtp.pass": "***" })).status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenLastCalledWith([{ key: "platform.name", value: "***" }], "u1");
  });

  it("rejects malformed JSON with the shared bodySchema error envelope", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "Request body is not valid JSON" });
    expect(mocks.setManySettings).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("normalizes valid runtime settings before persisting", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "runtime.commandExecutionTimeoutMs": "120000.9" }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([
      { key: "runtime.commandExecutionTimeoutMs", value: "120000" },
    ], "u1");
  });

  it("normalizes and persists bounded system setting values", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        "platform.name": "  控制台  ",
        "platform.logo": " /logo.png ",
        "session.timeout": "900.9",
        "password.minLength": "12.9",
        "password.requireUppercase": "false",
        "smtp.port": "587.9",
        "smtp.from": " ops@example.com ",
      }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([
      { key: "platform.name", value: "控制台" },
      { key: "platform.logo", value: "/logo.png" },
      { key: "session.timeout", value: "900" },
      { key: "password.minLength", value: "12" },
      { key: "password.requireUppercase", value: "false" },
      { key: "smtp.port", value: "587" },
      { key: "smtp.from", value: "ops@example.com" },
    ], "u1");
  });

  it("explains an invalid value in the language of the request (H-3)", async () => {
    const save = (language: string) => route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json", "accept-language": language, cookie: `vps-locale=${language}` },
      body: JSON.stringify({ "platform.name": "" }),
    }));
    const english = await (await save("en")).json();
    expect(String(english.error)).toBe("Platform name is required");
    const chinese = await (await save("zh")).json();
    expect(String(chinese.error)).toBe("平台名称不能为空");
  });

  // The setting's name inside the sentence was an English literal: a Chinese page read
  // "Session timeout 必须在 300–2592000 之间".
  it("names the setting in the language of the request too", async () => {
    mocks.isValidSettingKey.mockReturnValue(true);
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    const save = (language: string, body: Record<string, string>) => route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      // An address of its own: this file runs against the real limiter, 30 writes a minute per address.
      headers: { "content-type": "application/json", cookie: `vps-locale=${language}`, "x-forwarded-for": "203.0.113.50" },
      body: JSON.stringify(body),
    })).then(async (response) => String((await response.json()).error));

    expect(await save("zh", { "session.timeout": "10" })).toBe("“会话超时（秒）”必须在 300–2592000 之间");
    expect(await save("zh", { "password.minLength": "abc" })).toBe("“密码最小长度”必须是数字");
    expect(await save("zh", { "smtp.port": "70000" })).toBe("“邮件通知（SMTP） · 端口”必须在 1–65535 之间");
    expect(await save("en", { "session.timeout": "10" })).toBe("“Session timeout (seconds)” must be between 300 and 2592000");
    expect(await save("en", { "password.minLength": "abc" })).toBe("“Minimum password length” must be a number");
    expect(await save("en", { "smtp.port": "70000" })).toBe("“Email notifications (SMTP) · Port” must be between 1 and 65535");
    // A choice that does not exist, a switch and a runtime number are named the same way, with no place left open.
    expect(await save("zh", { "command.approvalPolicy": "sometimes" })).toBe("“直接命令审批”的值无效");
    expect(await save("zh", { "smtp.enabled": "maybe" })).toBe("“邮件通知（SMTP） · 启用 SMTP”只能是 true 或 false");
    expect(await save("zh", { "runtime.commandExecutionTimeoutMs": "1" })).toBe("“命令执行超时（毫秒）”必须在 5000–3600000 之间");
    vi.unstubAllEnvs();
  });

  it("rejects invalid system setting values before persisting", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        "platform.logo": "ftp://example.com/logo.png",
        "session.timeout": "10",
        "password.minLength": "4",
        "smtp.from": "not-an-email",
      }),
    }));
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(String(payload.error)).toMatch(/Logo URL|Session|Password|sender|发件人|必须/i);
    expect(mocks.setManySettings).not.toHaveBeenCalled();
  });

  it("accepts an empty host-key pin policy (env fallback) next to edited security settings", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "security.loginLockoutMinutes": "20", "security.sshEnforceHostKeyPin": "" }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith(expect.arrayContaining([
      { key: "security.sshEnforceHostKeyPin", value: "" },
    ]), "u1");
    const invalid = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "security.sshEnforceHostKeyPin": "yes" }),
    }));
    expect(invalid.status).toBe(400);
  });

  it("stores the default sync login only as credential or one-time-key", async () => {
    // Its own URL path is its own rate-limit bucket, so these requests leave the other tests' budget alone.
    const url = "http://local/api/settings/__sync-target-auth-test";
    for (const value of ["credential", "one-time-key"]) {
      const response = await route.PATCH(new Request(url, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ "sync.targetAuthDefault": value }),
      }));
      expect(response.status).toBe(200);
      expect(mocks.setManySettings).toHaveBeenLastCalledWith([{ key: "sync.targetAuthDefault", value }], "u1");
    }
    for (const value of ["", "inherit", "password"]) {
      const invalid = await route.PATCH(new Request(url, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ "sync.targetAuthDefault": value }),
      }));
      expect(invalid.status).toBe(400);
    }
  });

  it("stores the RDP WebP switch as on, off or empty (the environment decides)", async () => {
    for (const value of ["true", "false", ""]) {
      const response = await route.PATCH(new Request("http://local/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ "rdp.webpImages": value }),
      }));
      expect(response.status).toBe(200);
      expect(mocks.setManySettings).toHaveBeenLastCalledWith([{ key: "rdp.webpImages", value }], "u1");
    }
    const invalid = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "rdp.webpImages": "webp" }),
    }));
    expect(invalid.status).toBe(400);
  });

  it("does not store a Turnstile secret Cloudflare does not know: it would refuse every login", async () => {
    const service = await vi.importActual<typeof import("@/lib/settings/service")>("@/lib/settings/service");
    const tx = { $executeRaw: vi.fn(), setting: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn() } };
    mocks.transaction.mockImplementation(fn => fn(tx));
    mocks.setManySettings.mockImplementation(service.setManySettings);
    mocks.getSetting.mockResolvedValue("");
    const save = (body: Record<string, string>) => route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      // The page's Turnstile check passed (the new pair of keys is proven before the secret's own check).
      body: JSON.stringify({ ...body, turnstileProbeToken: "probe-token" }),
    }));
    mocks.checkTurnstileSecret.mockResolvedValueOnce("invalid-secret");
    const refused = await save({ "security.turnstileSiteKey": "0xSITE", "security.turnstileSecretKey": " 0xWRONG " });
    expect(refused.status).toBe(400);
    expect(mocks.checkTurnstileSecret).toHaveBeenCalledWith("0xWRONG");
    expect(tx.$executeRaw).toHaveBeenCalledBefore(tx.setting.findMany);
    expect(tx.setting.upsert).not.toHaveBeenCalled();

    // A staged secret, sealed as the hub stores every secret.
    const { encrypt } = await vi.importActual<typeof import("@/lib/crypto/service")>("@/lib/crypto/service");
    tx.setting.findMany.mockResolvedValueOnce([{ key: "security.turnstileSecretKey", value: encrypt("previously-staged") }]);
    mocks.checkTurnstileSecret.mockResolvedValueOnce("invalid-secret");
    expect((await save({ "security.turnstileSiteKey": "activate" })).status).toBe(400);
    expect(mocks.checkTurnstileSecret).toHaveBeenLastCalledWith("previously-staged");
    expect(tx.setting.upsert).not.toHaveBeenCalled();

    const saved = await save({ "security.turnstileSiteKey": "0xSITE", "security.turnstileSecretKey": "0xRIGHT" });
    expect(saved.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([{ key: "security.turnstileSiteKey", value: "0xSITE" }, { key: "security.turnstileSecretKey", value: "0xRIGHT" }], "u1");

    // Clearing turns it off without asking Cloudflare.
    mocks.checkTurnstileSecret.mockClear();
    expect((await save({ "security.turnstileSecretKey": "" })).status).toBe(200);
    expect(mocks.checkTurnstileSecret).not.toHaveBeenCalled();
  });

  it("turns Turnstile on (or changes its keys) only with a widget token that verifies against the new pair", async () => {
    mocks.setManySettings.mockResolvedValue(undefined);
    mocks.getSetting.mockImplementation(async (key: string) => (key === "security.turnstileSecretKey" ? "0xSTORED" : ""));
    const patch = (body: Record<string, string>) => route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    // No token: nothing is stored, and the page is told to run the check.
    mocks.verifyTurnstileProbe.mockResolvedValueOnce({ ok: false, reason: "missing" });
    const missing = await patch({ "security.turnstileSiteKey": "0xNEWSITE" });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ turnstileProbe: "missing" });
    // The candidate pair is the new site key with the stored (masked) secret.
    expect(mocks.verifyTurnstileProbe).toHaveBeenLastCalledWith({ siteKey: "0xNEWSITE", secretKey: "0xSTORED" }, undefined);
    expect(mocks.setManySettings).not.toHaveBeenCalled();

    mocks.verifyTurnstileProbe.mockResolvedValueOnce({ ok: false, reason: "rejected", codes: "invalid-input-response" });
    expect(await (await patch({ "security.turnstileSiteKey": "0xNEWSITE", turnstileProbeToken: "stale" })).json()).toMatchObject({ turnstileProbe: "rejected" });
    expect(mocks.setManySettings).not.toHaveBeenCalled();

    mocks.verifyTurnstileProbe.mockResolvedValueOnce({ ok: true });
    expect((await patch({ "security.turnstileSiteKey": "0xNEWSITE", turnstileProbeToken: "fresh" })).status).toBe(200);
    expect(mocks.verifyTurnstileProbe).toHaveBeenLastCalledWith({ siteKey: "0xNEWSITE", secretKey: "0xSTORED" }, "fresh");
    expect(mocks.setManySettings).toHaveBeenCalledWith([{ key: "security.turnstileSiteKey", value: "0xNEWSITE" }], "u1");

    // Turning it off needs no proof.
    mocks.verifyTurnstileProbe.mockClear();
    expect((await patch({ "security.turnstileSiteKey": "" })).status).toBe(200);
    expect(mocks.verifyTurnstileProbe).not.toHaveBeenCalled();
  });

  it("accepts bounded SSH idle timeout runtime settings", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "runtime.sshIdleTimeoutSec": "600.8" }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([
      { key: "runtime.sshIdleTimeoutSec", value: "600" },
    ], "u1");
  });

  it("accepts bounded Operation Tasks list limit runtime settings", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "runtime.operationTaskListLimit": "250.9" }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([
      { key: "runtime.operationTaskListLimit", value: "250" },
    ], "u1");
  });

  it("accepts bounded AI list limit runtime settings", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        "runtime.aiProviderListLimit": "80.9",
        "runtime.aiConversationListLimit": "350.2",
      }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenCalledWith([
      { key: "runtime.aiProviderListLimit", value: "80" },
      { key: "runtime.aiConversationListLimit", value: "350" },
    ], "u1");
  });

  it("rejects out-of-range runtime settings", async () => {
    const response = await route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "runtime.commandExecutionTimeoutMs": "1" }),
    }));

    expect(response.status).toBe(400);
    expect(mocks.setManySettings).not.toHaveBeenCalled();
  });

  it("turns Telegram off while clearing its target in one save", async () => {
    // The target is required to send, not to stay off: requiring it here
    // made the user keep (or re-type) the value they meant to remove.
    const patch = (body: Record<string, string>) => route.PATCH(new Request("http://local/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    const { validateSettingBindings } = await import("@/lib/settings/bindings");
    mocks.setManySettings.mockImplementation(async (entries: { key: string; value: string }[]) =>
      validateSettingBindings(new Map([["telegram.enabled", "true"]]), new Map(entries.map((row) => [row.key, row.value]))));
    const off = await patch({ "telegram.enabled": "false", "telegram.chatId": "" });
    expect(off.status).toBe(200);
    expect(mocks.setManySettings).toHaveBeenLastCalledWith([
      { key: "telegram.enabled", value: "false" },
      { key: "telegram.chatId", value: "" },
    ], "u1");

    // Enabled (in this save or already), the target is still required.
    expect((await patch({ "telegram.enabled": "true", "telegram.chatId": "" })).status).toBe(400);
    expect((await patch({ "telegram.chatId": "" })).status).toBe(400);
  });
});

