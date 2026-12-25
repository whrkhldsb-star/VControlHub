/**
 * The browser and the system of a sign-in, read from its User-Agent header: what the account's list of signed-in
 * devices says in words and what its audit records name. Browser-safe and pure.
 *
 * Only what people sign in with is recognised; anything else (a script, a new browser) is null, and the page says
 * it is unknown. Order matters: Edge, Opera and the in-app browsers also call themselves Chrome and Safari, an
 * Android or HarmonyOS phone also says Linux, and an iPhone also says "like Mac OS X". iPadOS asks for desktop
 * pages by default and then reads as a Mac: only an iPad that says so is one.
 */

export const DEVICE_BROWSERS = ["edge", "opera", "samsung", "wechat", "qq", "uc", "quark", "huawei", "firefox", "chrome", "safari"] as const;
export const DEVICE_SYSTEMS = ["harmonyos", "ipad", "iphone", "android", "chromeos", "windows", "macos", "linux"] as const;

export type DeviceBrowser = (typeof DEVICE_BROWSERS)[number];
export type DeviceSystem = (typeof DEVICE_SYSTEMS)[number];
export type DeviceLabel = { browser: DeviceBrowser | null; system: DeviceSystem | null };

const BROWSER_PATTERNS: Record<DeviceBrowser, RegExp> = {
  edge: /\bEdg(?:e|A|iOS)?\//,
  opera: /\b(?:OPR|Opera|OPiOS)\//,
  samsung: /\bSamsungBrowser\//,
  wechat: /\bMicroMessenger\//,
  qq: /\bM?QQBrowser\//,
  uc: /\bUC ?Browser\//,
  quark: /\bQuark\//,
  huawei: /\bHuaweiBrowser\//,
  firefox: /\b(?:Firefox|FxiOS)\//,
  chrome: /\b(?:Chrome|CriOS|Chromium)\//,
  safari: /\bVersion\/[\d.]+\b.*\bSafari\//,
};

const SYSTEM_PATTERNS: Record<DeviceSystem, RegExp> = {
  harmonyos: /\b(?:OpenHarmony|HarmonyOS)\b/,
  ipad: /\biPad\b/,
  iphone: /\bi(?:Phone|Pod)\b/,
  android: /\bAndroid\b/,
  chromeos: /\bCrOS\b/,
  windows: /\bWindows\b/,
  macos: /\bMac OS X\b|\bMacintosh\b/,
  linux: /\bLinux\b|\bX11\b/,
};

/** The names an audit record keeps (stored data, not page text: the same in every language). */
export const DEVICE_BROWSER_NAMES: Record<DeviceBrowser, string> = {
  edge: "Edge", opera: "Opera", samsung: "Samsung Internet", wechat: "WeChat", qq: "QQ Browser", uc: "UC Browser",
  quark: "Quark", huawei: "Huawei Browser", firefox: "Firefox", chrome: "Chrome", safari: "Safari",
};
export const DEVICE_SYSTEM_NAMES: Record<DeviceSystem, string> = {
  harmonyos: "HarmonyOS", ipad: "iPad", iphone: "iPhone", android: "Android", chromeos: "ChromeOS",
  windows: "Windows", macos: "macOS", linux: "Linux",
};

export function describeUserAgent(userAgent: string | null | undefined): DeviceLabel {
  const ua = userAgent ?? "";
  return {
    browser: DEVICE_BROWSERS.find((key) => BROWSER_PATTERNS[key].test(ua)) ?? null,
    system: DEVICE_SYSTEMS.find((key) => SYSTEM_PATTERNS[key].test(ua)) ?? null,
  };
}

/** One signed-in device as the security page receives it. `id` is the sign-in's revocation key: it signs out nothing by itself. */
export type SignedInDevice = DeviceLabel & {
  id: string;
  current: boolean;
  ip: string | null;
  userAgent: string | null;
  signedInAt: string;
  lastSeenAt: string;
};
