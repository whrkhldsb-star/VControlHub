// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ValidationError } from "@/lib/errors";
import { RUNTIME_SETTING_DEFINITIONS, RUNTIME_SETTING_KEYS, isRuntimeSettingKey } from "../runtime-definitions";
import { resolveRuntimeSettingSummary } from "../runtime-values";
import { isSensitiveKey, SETTING_DEFAULTS, SETTING_VALUE_SCHEMAS, VALID_SETTING_KEYS } from "../schema";
import { isValidSettingKey, normalizeStoredSetting } from "../service";

describe("public setting definitions", () => {
  it("shows all pages by default and only accepts optional navigation pages", () => {
    const key = "navigation.hiddenPages";
    expect(SETTING_DEFAULTS[key]).toBe("");
    expect(normalizeStoredSetting(key, " /ai, /docker, /ai ")).toBe("/docker,/ai");
    for (const value of ["/settings", "/servers", "/ai,/unknown", "/ai?panel=providers", "/docker/jobs"]) {
      expect(() => normalizeStoredSetting(key, value)).toThrow(ValidationError);
    }
  });

  it("provides a valid default and exactly one value rule for every public key", () => {
    expect(Object.keys(SETTING_DEFAULTS)).toEqual(VALID_SETTING_KEYS);
    for (const key of VALID_SETTING_KEYS) {
      expect(isValidSettingKey(key), key).toBe(true);
      expect(Object.hasOwn(SETTING_VALUE_SCHEMAS, key), key).toBe(!isRuntimeSettingKey(key));
      const value = SETTING_DEFAULTS[key];
      expect(normalizeStoredSetting(key, value), key).toBe(value);
    }
    expect(VALID_SETTING_KEYS.filter(isSensitiveKey).sort()).toEqual([
      "offsite.accessKeyId", "offsite.secretAccessKey", "qq.appSecret", "security.turnstileSecretKey", "smtp.pass", "telegram.botToken", "wechat.key",
    ]);
  });

  it("protects private or historical secrets without making them public settings", () => {
    for (const key of ["offsite.access-key-id", "legacy.apiKey", "private.password"]) {
      expect(isSensitiveKey(key)).toBe(true);
      expect(isValidSettingKey(key)).toBe(false);
      expect(normalizeStoredSetting(key, "private")).toBe("private");
    }
    expect(isValidSettingKey("toString")).toBe(false);
  });

  it("says what is wrong with a value, and names the part of a list that does not fit", () => {
    const refusal = (key: string, value: string) => {
      try { return normalizeStoredSetting(key, value); } catch (error) { return error instanceof ValidationError ? error.message : error; }
    };
    expect(refusal("platform.name", "  ")).toBe("平台名称不能为空");
    expect(refusal("platform.name", "名".repeat(81))).toBe("平台名称不能超过 80 个字符");
    expect(refusal("platform.logo", "ftp://a/b.png")).toBe("Logo URL 仅支持 http(s) 或站内路径");
    expect(refusal("password.minLength", "7")).toBe("“密码最小长度”必须在 8–128 之间");
    expect(refusal("password.minLength", " ")).toBe("“密码最小长度”必须是数字");
    expect(refusal("smtp.port", "")).toBe("587");
    expect(refusal("smtp.alertRecipients", "a@b.cn；wrong\nc@d.cn")).toBe("告警收件人地址格式无效：wrong");
    expect(refusal("smtp.alertRecipients", " a@b.cn；\nc@d.cn ")).toBe("a@b.cn,c@d.cn");
    expect(refusal("telegram.chatId", "-100123, me")).toBe("Telegram Chat ID 格式无效：me（应为数字或 @channelusername）");
    expect(refusal("platform.defaultTheme", " Light ")).toBe("light");
    expect(refusal("platform.defaultLocale", "fr")).toBe("默认语言只能是 zh 或 en");
    expect(refusal("security.sshEnforceHostKeyPin", " ")).toBe("");
    expect(refusal("offsite.retentionDays", "12.3")).toBe("“异地备份（S3 兼容） · 保留天数”必须是数字");
    expect(refusal("ai.maxFullAutoTtlMinutes", "1")).toBe("“全自动模式最长时限（分钟）”的值无效");
  });

  it("uses each runtime definition for bounds, blank resets and restart flags", () => {
    const restart = [];
    for (const key of RUNTIME_SETTING_KEYS) {
      const { min, max, defaultValue, requiresRestart } = RUNTIME_SETTING_DEFINITIONS[key];
      expect(SETTING_DEFAULTS[key], key).toBe(String(defaultValue));
      expect(normalizeStoredSetting(key, ""), key).toBe(String(defaultValue));
      for (const value of [min, max]) expect(normalizeStoredSetting(key, String(value)), key).toBe(String(value));
      for (const value of [min - 1, max + 1]) {
        expect(() => normalizeStoredSetting(key, String(value)), key).toThrow(ValidationError);
      }
      expect(resolveRuntimeSettingSummary(key).requiresRestart, key).toBe(requiresRestart);
      if (requiresRestart) restart.push(key);
    }
    expect(restart.sort()).toEqual([
      "monitoring.healthSampleIntervalMinutes", "monitoring.serviceWatchIntervalMinutes", "runtime.commandReconcileIntervalMs",
      "runtime.sshKeepaliveCountMax", "runtime.sshKeepaliveIntervalMs", "runtime.sshWsHeartbeatIntervalMs",
    ]);
  });
});
