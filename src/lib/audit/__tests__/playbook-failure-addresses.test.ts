import { describe, expect, it } from "vitest";

import { projectPlaybookAuditEntry } from "../playbook-messages";

const entry = (failedError: unknown, action = "playbook.run.failed") => ({ action, detail: { runId: "run-1", failedStepId: "s1", failedError } as never });

describe("request addresses in a playbook failure's audit entry", () => {
  it("hides each address and keeps what the step said about the failure", () => {
    expect(projectPlaybookAuditEntry(entry("curl: (22) HTTPS://user:pw@api.example.test/v1?token=abc returned error: 404 (see http://docs.example.test/404)")).detail)
      .toEqual({ runId: "run-1", failedStepId: "s1", failedError: "curl: (22) [URL] returned error: 404 (see [URL]" });
  });

  it("leaves an error without an address, another action and a step without an error as recorded", () => {
    for (const row of [entry("Command exited with code 1"), entry(null), entry("see https://example.test/", "playbook.run.completed")]) {
      expect(projectPlaybookAuditEntry(row)).toBe(row);
    }
  });
});
