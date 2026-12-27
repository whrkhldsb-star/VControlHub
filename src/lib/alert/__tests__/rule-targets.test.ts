import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { configurationDigest } from "../channel-grants";
import { combinedServerIdFilter, indexRuleTargets, ruleWatches } from "../rule-targets";

describe("the servers an alert rule watches", () => {
  it("watches every server, every one without those left out, or the named ones", () => {
    const watched = (serverIds: string[], excludedServerIds: string[]) => ["a", "b", "c"].filter((id) => ruleWatches({ serverIds, excludedServerIds }, id));
    expect(watched([], [])).toEqual(["a", "b", "c"]);
    expect(watched([], ["b"])).toEqual(["a", "c"]);
    expect(watched(["a", "b"], [])).toEqual(["a", "b"]);
    expect(watched(["a", "b"], ["b"])).toEqual(["a"]);
  });

  it("combines an owner's rules without probing a server none of them watches", () => {
    const rule = (serverIds: string[], excludedServerIds: string[] = []) => ({ serverIds, excludedServerIds });
    expect(combinedServerIdFilter([rule([])])).toBeUndefined();
    expect(combinedServerIdFilter([rule(["a", "b"], ["b"]), rule(["a", "c"])])).toEqual({ in: ["a", "c"] });
    expect(combinedServerIdFilter([rule(["a"], ["a"])])).toEqual({ in: [] });
    expect(combinedServerIdFilter([rule([], ["a", "b"]), rule([], ["b", "c"])])).toEqual({ notIn: ["b"] });
    expect(combinedServerIdFilter([rule([], ["a", "b"]), rule(["a", "b"], ["b"])])).toEqual({ notIn: ["b"] });
    expect(combinedServerIdFilter([rule(["b"]), rule([], ["b"])])).toBeUndefined();
  });

  it("looks up named servers in snapshot order without rescanning the fleet for each rule", () => {
    const fleet = Array.from({ length: 10_000 }, (_, i) => String(i));
    let reads = 0;
    const select = indexRuleTargets(fleet, id => { reads++; return id; }, id => id !== "8");
    expect(reads).toBe(fleet.length);
    const rule = { serverIds: ["9999", "8", "missing", "8", "3"], excludedServerIds: ["3"] };
    for (let i = 0; i < 1_000; i++) expect(select(rule)).toEqual(["8", "9999"]);
    expect(reads).toBe(fleet.length);
    const defaults = select({ serverIds: [], excludedServerIds: ["5"] });
    expect(defaults).toHaveLength(9_998);
    expect(defaults).not.toContain("5");
    expect(defaults).not.toContain("8");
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
