import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { t } from "@/lib/i18n/translations";
import { BackupFailure } from "../backup-failure";

const zh = ((key: string, vars?: Record<string, string | number>) => t(key, "zh", vars)) as Parameters<typeof BackupFailure>[0]["t"];

it("[P3-12] says a failed backup's reason in one sentence and folds the tool's output away", () => {
  const message = "tar.exe exited with code 2: tar (child): Cannot connect to E: resolve failed\nCommand: tar -czf E:\\backups\\x.tar.gz";
  const { container } = render(<BackupFailure t={zh} message={message} />);
  expect(screen.getByText("错误：tar.exe exited with code 2: tar (child): Cannot connect to E: resolve failed")).toBeInTheDocument();
  const fold = container.querySelector("details")!;
  expect(fold.open).toBe(false);
  expect(fold.querySelector("summary")).toHaveTextContent("查看工具输出");
  expect(fold.querySelector("pre")).toHaveTextContent("Command: tar -czf");
});

it("has nothing to fold when the reason is the whole message", () => {
  const { container } = render(<BackupFailure t={zh} message="pg_dump not found." />);
  expect(screen.getByText("错误：pg_dump not found.")).toBeInTheDocument();
  expect(container.querySelector("details")).toBeNull();
});
