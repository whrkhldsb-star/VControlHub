// @vitest-environment node
import { describe, expect, it } from "vitest";

import { getOperationTaskTitle } from "../domain-labels";
import { localizeRequestTitle } from "../request-title";
import { t } from "../translations";

const zh = (key: string, vars?: Record<string, string | number>) => t(key, "zh", vars);
const en = (key: string, vars?: Record<string, string | number>) => t(key, "en", vars);

describe("titles of requests the platform files for someone", () => {
  it("says the stored label in the reader's language and leaves the name as it was given", () => {
    expect(localizeRequestTitle("Deployment: Nginx: edge", zh)).toBe("部署：Nginx: edge");
    expect(localizeRequestTitle("Rollback deployment: Nginx", zh)).toBe("回滚部署：Nginx");
    expect(localizeRequestTitle("Scheduled task: 每晚清理", en)).toBe("Scheduled task: 每晚清理");
    expect(localizeRequestTitle("Scheduled task retry: 每晚清理", zh)).toBe("定时任务重试：每晚清理");
    expect(localizeRequestTitle("AI automation: 重启服务", zh)).toBe("AI 自动化：重启服务");
  });

  it("names a playbook's step without the playbook's id", () => {
    expect(localizeRequestTitle("Playbook cmselw504000cqhjx0e9m5hz9: 检查磁盘", zh)).toBe("Playbook 步骤：检查磁盘");
    expect(localizeRequestTitle("Playbook cmselw504000cqhjx0e9m5hz9: Check disk", en)).toBe("Playbook step: Check disk");
  });

  it("keeps the title a person wrote", () => {
    expect(localizeRequestTitle("Playbook notes: read first", zh)).toBe("Playbook notes: read first");
    expect(localizeRequestTitle("重启 nginx", en)).toBe("重启 nginx");
  });

  it("reaches the task center, where a command stands beside jobs", () => {
    expect(getOperationTaskTitle(zh, { source: "command", title: "Deployment: Nginx" })).toBe("部署：Nginx");
  });
});
