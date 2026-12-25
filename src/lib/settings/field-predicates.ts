/** Rules shared by the browser form and the persistence schemas. No validation-library dependency. */
export const FULL_AUTO_TTL_MINUTES = { defaultValue: 240, min: 5, max: 10_080 } as const;
export const PASSWORD_MIN_LENGTH = { defaultValue: 8, min: 8, max: 128 } as const;
export const SMTP_PORT = { defaultValue: 587, min: 1, max: 65_535 } as const;
export const OFFSITE_WINDOW_HOUR = { defaultValue: 3, min: 0, max: 23 } as const;
export const OFFSITE_RETENTION_DAYS = { defaultValue: 30, min: 1, max: 3650 } as const;
export function validFullAutoTtl(value: string) {
  const text = value.trim(), n = Number(text);
  return /^\d+$/.test(text) && n >= FULL_AUTO_TTL_MINUTES.min && n <= FULL_AUTO_TTL_MINUTES.max;
}

export function isSettingsEmail(value: string): boolean {
  if (/[\r\n\u2028\u2029]/.test(value)) return false;
  const at = value.indexOf("@", 1);
  return at !== -1 && value.lastIndexOf(".", value.length - 2) > at + 1;
}

export function isPlatformLogoUrl(value: string) {
  if (!value) return true;
  if (value.includes("\\") || /[\r\n\t]/.test(value)) return false;
  if (value.startsWith("/")) return !value.startsWith("//");
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

// The form needs to recognize the same secret fields as persistence without
// importing Zod. Each secret starts unset and selects its server-side rule.
export const SECRET_SETTING_FORMATS = {
  "smtp.pass": "trimmed",
  "telegram.botToken": "botToken",
  "wechat.key": "pushKey",
  "qq.appSecret": "trimmed",
  "offsite.accessKeyId": "text",
  "offsite.secretAccessKey": "text",
  "security.turnstileSecretKey": "turnstile",
} as const;

export function isSensitiveKey(key: string): boolean {
  if (Object.hasOwn(SECRET_SETTING_FORMATS, key) || key === "offsite.access-key-id") return true;
  // Historical and private rows still need masking during reads and export.
  const leaf = key.slice(key.lastIndexOf(".") + 1);
  return /^(pass|password|secret|token|apiKey|privateKey|accessKey|secretKey)$/i.test(leaf) || /-(?:secret|key|token|password)$/i.test(leaf);
}
export const MASKED_VALUE = "***";
