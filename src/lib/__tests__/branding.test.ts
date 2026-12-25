import { describe, expect, it } from "vitest";

import { getAppMetadataTitle, getPublicLabel, getSiteName } from "../branding";
import { getAppName, getAppSlug } from "@/lib/settings/app-identity";

describe("branding helpers", () => {
  it("uses stable defaults when env is empty", () => {
    expect(getAppName({} as NodeJS.ProcessEnv)).toBe("VControlHub");
    expect(getAppSlug({} as NodeJS.ProcessEnv)).toBe("vcontrolhub");
    expect(getSiteName({} as NodeJS.ProcessEnv)).toBe("VControlHub");
    expect(getPublicLabel({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(getAppMetadataTitle({} as NodeJS.ProcessEnv)).toBe("VControlHub | Unified server management, approval-based command execution, distributed cloud drive, and media browsing platform");
  });

  it("falls back to the generic public label when env uses app branding tokens or install domain", () => {
    const env = {
      NODE_ENV: "test",
      APP_NAME: "WHRKHLDsb",
      APP_SLUG: "whrkhldsb",
      DOMAIN: "whrkhldsb.qzz.io",
      NEXT_PUBLIC_APP_PUBLIC_LABEL: "WHRKHLDsb",
    } as NodeJS.ProcessEnv;

    expect(getSiteName(env)).toBe("WHRKHLDsb");
    expect(getPublicLabel(env)).toBeUndefined();
    expect(getPublicLabel({ ...env, NEXT_PUBLIC_APP_PUBLIC_LABEL: "whrkhldsb.qzz.io" })).toBeUndefined();
  });

  it("respects env overrides and normalizes the slug", () => {
    const env = {
      NODE_ENV: "test",
      APP_NAME: "My App",
      APP_SLUG: "My App!!",
      SITE_NAME: "云盘中心",
      NEXT_PUBLIC_APP_PUBLIC_LABEL: "统一入口",
    } as NodeJS.ProcessEnv;

    expect(getAppName(env)).toBe("My App");
    expect(getAppSlug(env)).toBe("my-app");
    expect(getSiteName(env)).toBe("云盘中心");
    expect(getPublicLabel(env)).toBe("统一入口");
    expect(getAppMetadataTitle(env)).toBe("云盘中心 | Unified server management, approval-based command execution, distributed cloud drive, and media browsing platform");
  });
});
