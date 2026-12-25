import { describe, expect, it } from "vitest";

import type { ExportFile } from "../config-schema";
import { describeImportIssues } from "../import-issue-text";

describe("what an import would run into, in words", () => {
  const tables = {
    alertRules: [{ id: "cm-rule", name: "CPU 使用率过高" }], users: [{ id: "u1", username: "ops", displayName: "" }],
    announcements: [{ id: "a1", title: "维护通知" }],
  } as unknown as ExportFile["tables"];

  it("names a row as people know it and words the services' problems, which the browser has no text for", () => {
    expect(describeImportIssues([
      { table: "alertRules", id: "cm-rule", reason: "backend.alert.webhookUrlRequired" },
      { table: "users", id: "u1", reason: "systemConfig.import.preview.warning.credentialsNeedSourceKey" },
      { table: "announcements", id: "a1", reason: "backend.announcement.expiresAtMustBeAfterStartsAt", blocking: true },
      { table: "settings", id: "smtp.port", reason: "backend.settings.mustBeBetween", text: "“端口”必须在 1–65535 之间", blocking: true },
      { table: "storageAccess", id: "grant-1", reason: "nav.customerLabel", blocking: true },
    ], tables)).toEqual([
      expect.objectContaining({ name: "CPU 使用率过高", text: expect.stringMatching(/Webhook/) }),
      // The page has this text itself.
      { table: "users", id: "u1", reason: "systemConfig.import.preview.warning.credentialsNeedSourceKey", name: "ops" },
      expect.objectContaining({ name: "维护通知", text: expect.not.stringContaining("backend.") }),
      expect.objectContaining({ name: "邮件通知（SMTP） · 端口", text: "“端口”必须在 1–65535 之间" }),
      { table: "storageAccess", id: "grant-1", reason: "nav.customerLabel", blocking: true },
    ]);
  });
});
