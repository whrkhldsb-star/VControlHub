import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { I18nProvider } from "@/lib/i18n/provider";
import { useClientName, useDeviceName } from "../use-device-name";

const inLocale = (locale: "zh" | "en") => ({ wrapper: ({ children }: { children: ReactNode }) => <I18nProvider initialLocale={locale}>{children}</I18nProvider> });

describe("the names of devices and clients", () => {
  it("says browser and system in the reader's language, and which of them it does not know", () => {
    const zh = renderHook(() => useDeviceName(), inLocale("zh")).result.current;
    const en = renderHook(() => useDeviceName(), inLocale("en")).result.current;
    expect(zh({ browser: "chrome", system: "windows" })).toBe("Chrome · Windows");
    expect(zh({ browser: "wechat", system: null })).toBe("微信 · 未知系统");
    expect(en({ browser: null, system: "iphone" })).toBe("Unknown browser · iPhone");
  });

  it("names a program by what it calls itself", () => {
    const client = renderHook(() => useClientName(), inLocale("en")).result.current;
    expect(client("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1")).toBe("Safari · iPhone");
    expect(client("aria2/1.37.0")).toBe("aria2/1.37.0");
    expect(client("Wget/1.21.4 linux-gnu")).toBe("Wget/1.21.4");
    expect(client(null)).toBeNull();
  });
});
