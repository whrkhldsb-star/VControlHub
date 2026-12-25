import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { configurationDigest } from "../channel-grants";
import { ruleServerIdFilter, ruleWatches } from "../rule-targets";

describe("the servers an alert rule watches", () => {
  it("watches every server, every one without those left out, or the named ones", () => {
    const watched = (serverIds: string[], excludedServerIds: string[]) => ["a", "b", "c"].filter((id) => ruleWatches({ serverIds, excludedServerIds }, id));
    expect(watched([], [])).toEqual(["a", "b", "c"]);
    expect(watched([], ["b"])).toEqual(["a", "c"]);
    expect(watched(["a", "b"], [])).toEqual(["a", "b"]);
    expect(watched(["a", "b"], ["b"])).toEqual(["a"]);
  });

  it("asks the database for no server the rule may not watch, and for no condition when it watches all", () => {
    expect(ruleServerIdFilter({ serverIds: [], excludedServerIds: [] })).toBeUndefined();
    expect(ruleServerIdFilter({ serverIds: [], excludedServerIds: ["b"] })).toEqual({ notIn: ["b"] });
    expect(ruleServerIdFilter({ serverIds: ["a"], excludedServerIds: [] })).toEqual({ in: ["a"] });
    expect(ruleServerIdFilter({ serverIds: ["a", "b"], excludedServerIds: ["b"] })).toEqual({ in: ["a", "b"], notIn: ["b"] });
  });

  it("keeps an administrator's channel grant from before rules left servers out, and asks again once one is left out", () => {
    const rule = {
      id: "r1", teamId: "t1", name: "CPU", metric: "cpu_usage", operator: "gte", threshold: 90, enabled: true, durationSeconds: 0,
      cooldownMinutes: 30, escalationMinutes: 30, silenceWindows: [], serverIds: [], excludedServerIds: [] as string[], playbookIds: [],
      onCallUserIds: [], webhookUrl: null, notifyChannels: ["in_app", "email"],
    };
    const before = createHash("sha256").update(JSON.stringify(["r1", "t1", "CPU", "cpu_usage", "gte", 90, true, 0, 30, 30, [], [], [], [], null, ["in_app", "email"]])).digest("hex");
    expect(configurationDigest(rule)).toBe(before);
    expect(configurationDigest({ ...rule, excludedServerIds: ["busy"] })).not.toBe(before);
  });
});
