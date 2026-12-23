// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ValidationError } from "@/lib/errors";
import { RUNTIME_SETTING_DEFINITIONS, RUNTIME_SETTING_KEYS, isRuntimeSettingKey } from "../runtime-definitions";
import { resolveRuntimeSettingSummary } from "../runtime-values";
import { isSensitiveKey, SETTING_DEFAULTS, SETTING_VALUE_SCHEMAS, SettingKey, VALID_SETTING_KEYS } from "../schema";
import { isValidSettingKey, normalizeStoredSetting } from "../service";

describe("public setting definitions", () => {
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
			expect(SettingKey.safeParse(key).success).toBe(false);
			expect(normalizeStoredSetting(key, "private")).toBe("private");
		}
		expect(isValidSettingKey("toString")).toBe(false);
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
