import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { agentDispatchDenialText, localizeDispatchDenial, readAgentDispatchDenial } from "../agent-dispatch-denial";

const refused = (stderr: string | null, overrides: Partial<{ status: string; claimedAt: Date | null }> = {}) =>
  ({ status: "FAILED", claimedAt: null, stderr, ...overrides });

describe("Agent dispatch denial", () => {
  it("round-trips the reason through the stored stderr users see", () => {
    const stderr = agentDispatchDenialText("server access revoked");
    expect(stderr).toBe("Command dispatch denied: server access revoked");
    expect(readAgentDispatchDenial(refused(stderr))).toEqual({ code: "AUTHORIZATION_REVOKED", reason: "server access revoked" });
  });

  it("decodes rows an earlier hub wrote with the same text", () => {
    expect(readAgentDispatchDenial(refused("Command dispatch denied: missing command:execute"))).toEqual({
      code: "AUTHORIZATION_REVOKED", reason: "missing command:execute",
    });
  });

  it("is stored whole in English and told whole in the reader's language", () => {
    const stderr = agentDispatchDenialText(encodeStructuredMessage({ code: "backend.stored.requester.targetUnavailable" }));
    expect(stderr).toBe("Command dispatch denied: the target server is disabled or no longer accessible to the creator");
    expect(localizeDispatchDenial(stderr, "zh")).toBe("命令没有发出：目标服务器已停用，或创建者已无法访问它");
    expect(localizeDispatchDenial(stderr, "en")).toBe("The command was not sent: the target server is disabled or no longer accessible to the creator");
    // What earlier hubs wrote, and a reason nobody knows any more.
    expect(localizeDispatchDenial("Command dispatch denied: command requester is disabled or no longer valid", "zh")).toBe("命令没有发出：创建者已停用或不再有效");
    expect(localizeDispatchDenial("Command dispatch denied: missing command:execute", "zh")).toBe("命令没有发出：missing command:execute");
    expect(localizeDispatchDenial("Permission denied (publickey)", "zh")).toBeNull();
  });

  it("distinguishes a token that lost its grant from the creator losing access", () => {
    const stderr = agentDispatchDenialText(encodeStructuredMessage({ code: "backend.stored.requester.tokenUnavailable" }));
    expect(localizeDispatchDenial(stderr, "zh")).toBe("命令没有发出：提交命令时使用的 API 令牌已失效，或已无权免审批执行此命令");
    expect(localizeDispatchDenial(stderr, "en")).toBe("The command was not sent: the API token used to submit this command is no longer valid or no longer allows it to run without approval");
  });

  it.each([
    ["an Agent's own failure", refused(agentDispatchDenialText("x"), { claimedAt: new Date() })],
    ["a completed job", refused(agentDispatchDenialText("x"), { status: "COMPLETED" })],
    ["an expired or cancelled job", refused("Agent job expired before an Agent claimed it", { status: "CANCELLED" })],
    ["an unclaimed failure with other output", refused("Permission denied (publickey)")],
    ["an unclaimed failure without output", refused(null)],
  ])("ignores %s", (_case, job) => {
    expect(readAgentDispatchDenial(job)).toBeNull();
  });

  it("is the only failure the hub writes on a job no Agent claimed", () => {
    // Every other FAILED write completes a job an Agent claimed; a new unclaimed failure would be misread here.
    const claim = readFileSync(path.join(__dirname, "../../server/agent/job-claim.ts"), "utf8");
    const results = readFileSync(path.join(__dirname, "../../server/agent/job-results.ts"), "utf8");
    expect(claim.match(/"FAILED"/g)).toHaveLength(1);
    expect(claim).toContain("agentDispatchDenialText(authorization.reason)");
    expect(results).toMatch(/status: "CLAIMED" },\s*data: {\s*status: input\.exitCode === 0 \? "COMPLETED" : "FAILED"/);
  });
});
