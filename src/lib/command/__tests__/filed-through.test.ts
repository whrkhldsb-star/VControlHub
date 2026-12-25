import { describe, expect, it } from "vitest";

import { t } from "@/lib/i18n/translations";
import { commandFiledThrough, parseCommandOriginFilter, sayFiledThrough } from "../filed-through";

const token = { name: "r7 夜间代理", hint: "whr_Rh0o…cPEM14" };
const say = (locale: "zh" | "en", request: Parameters<typeof commandFiledThrough>[0], room: "brief" | "full" = "brief") =>
  sayFiledThrough(commandFiledThrough(request, room), (key, values) => t(key, locale, values));

describe("what filed a command, after its requester's name", () => {
  it("[B4] says nothing when the requester typed it on the website", () => {
    expect(commandFiledThrough({ origin: "USER_UI" }, "full")).toEqual([]);
    expect(commandFiledThrough({ origin: null }, "full")).toEqual([]);
  });

  it("[B4] names the API token by its name, and with its hint where there is room", () => {
    expect(say("zh", { origin: "API", apiToken: token })).toBe("经令牌 r7 夜间代理");
    expect(say("en", { origin: "API", apiToken: token })).toBe("via token r7 夜间代理");
    expect(say("zh", { origin: "API", apiToken: token }, "full")).toBe("经令牌 r7 夜间代理（whr_Rh0o…cPEM14）");
    expect(say("en", { origin: "API", apiToken: token }, "full")).toBe("via token r7 夜间代理 (whr_Rh0o…cPEM14)");
  });

  it("[B4] says the API when a request came through it before its token was recorded", () => {
    expect(say("zh", { origin: "API" })).toBe("经 API");
    expect(say("en", { origin: "API" })).toBe("via the API");
  });

  it.each([
    ["AI_CHAT", "AI 助手", "AI assistant"],
    ["AI_AUTOMATION", "AI 自动化", "AI automation"],
    ["SCHEDULED_TASK", "定时任务", "Scheduled task"],
    ["PLAYBOOK", "Playbook", "Playbook"],
    ["DEPLOYMENT", "部署", "Deployment"],
    ["DEPLOYMENT_ROLLBACK", "部署回滚", "Deployment rollback"],
  ])("[B4] says %s in the approval centre's words", (origin, zh, en) => {
    expect(say("zh", { origin })).toBe(zh);
    expect(say("en", { origin })).toBe(en);
  });

  it("[B4] says both when the assistant worked through a token", () => {
    expect(say("zh", { origin: "AI_CHAT", apiToken: token })).toBe("AI 助手 · 经令牌 r7 夜间代理");
  });

  it("[B4] reads a source filter from an address in either case, and nothing else", () => {
    expect(parseCommandOriginFilter("api")).toBe("API");
    expect(parseCommandOriginFilter(" Scheduled_Task ")).toBe("SCHEDULED_TASK");
    expect(parseCommandOriginFilter("token")).toBeNull();
    expect(parseCommandOriginFilter(undefined)).toBeNull();
  });
});
