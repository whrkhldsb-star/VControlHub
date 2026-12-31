import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { RestoreBackupButton } from "../restore-backup-button";
import { expectBottomSheet, expectTouchTarget } from "@/test/ui-assertions";

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));

const source = { filePath: "backups/nightly.sql.gz", createdAt: "2026-05-29T00:00:00Z", note: "升级前快照" };
const plan = {
  checksumSha256: "a92e0ec81286ff0f9ccf5982a22a83a0b70082446d5fd7af0eb9a3ceacd16c86",
  component: "all",
  impact: { schema: "tenant_data", files: null },
  commands: {
    stopServices: "sudo systemctl stop vcontrolhub-next vcontrolhub-worker vcontrolhub-ssh-ws",
    safetySnapshot: "cd '/opt/app' && bash deploy/backup.sh --full 'backups/pre-restore-bak1-1.tar.gz'",
    restore: "cd '/opt/app' && CONFIRM_RESTORE=1 bash scripts/restore-full.sh 'backups/full.tar.gz' 'all' '/opt/app'",
    startServices: "sudo systemctl start vcontrolhub-ssh-ws vcontrolhub-worker vcontrolhub-next",
  },
};

describe("RestoreBackupButton (offline restore)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.post).mockResolvedValue({ offlineRestore: plan });
  });

  it("explains that restore is offline only and calls nothing until asked to verify", async () => {
    render(<RestoreBackupButton {...source} backupId="bak1" backupType="FULL" />);
    await userEvent.click(screen.getByRole("button", { name: "恢复" }));

    expect(screen.getByRole("dialog", { name: "离线恢复" })).toHaveTextContent(/只能在平台停机时执行/);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("verifies the backup on the server and shows the runbook in order", async () => {
    render(<RestoreBackupButton {...source} backupId="bak1" backupType="FULL" />);
    await userEvent.click(screen.getByRole("button", { name: "恢复" }));
    await userEvent.click(screen.getByRole("button", { name: "仅数据库" }));
    await userEvent.click(screen.getByRole("button", { name: "校验并生成步骤" }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/backups/bak1/restore", { component: "database" }));
    expect(await screen.findByText(/备份校验通过（SHA-256 a92e0ec81286…）/)).toBeInTheDocument();
    expect(screen.getByText(/PostgreSQL 中 tenant_data/)).toBeInTheDocument();
    const firstStep = screen.getByText(plan.commands.stopServices);
    expect(screen.getByTestId("restore-stop-warning").compareDocumentPosition(firstStep) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const commands = screen.getAllByText(/systemctl|backup\.sh|restore-full\.sh/).map((node) => node.textContent);
    expect(commands).toEqual([plan.commands.stopServices, plan.commands.safetySnapshot, plan.commands.restore, plan.commands.startServices]);
  });

  it("shows the server's refusal (e.g. checksum mismatch) instead of any steps", async () => {
    vi.mocked(api.post).mockRejectedValue(new Error("备份校验和验证失败，产物可能已损坏或被篡改"));
    render(<RestoreBackupButton {...source} backupId="bak1" backupType="DATABASE" />);
    await userEvent.click(screen.getByRole("button", { name: "恢复" }));
    await userEvent.click(screen.getByRole("button", { name: "校验并生成步骤" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("备份校验和验证失败");
    expect(screen.queryByText(/systemctl/)).not.toBeInTheDocument();
  });

  it("renders the dialog as a mobile bottom sheet with touch-sized actions", async () => {
    const user = userEvent.setup();
    render(<RestoreBackupButton {...source} backupId="bak1" backupType="DATABASE" />);

    await user.click(screen.getByRole("button", { name: "恢复" }));
    const dialog = await screen.findByRole("dialog", { name: "离线恢复" });
    expectBottomSheet(dialog);
    const closeButton = screen.getByRole("button", { name: "取消" });
    const prepareButton = screen.getByRole("button", { name: "校验并生成步骤" });
    expectTouchTarget(closeButton);
    expectTouchTarget(prepareButton);
    const footer = closeButton.parentElement as HTMLElement;
    expect(footer.className).toMatch(/flex-col-reverse/);
    expect(footer.className).toMatch(/sm:flex-row/);
  });

  it("never shows a plan for a component other than the one selected", async () => {
    // "All" was requested, the selection changed to files while it was
    // prepared, and the late "all" steps appeared under "files".
    let finishAll: (value: unknown) => void = () => undefined;
    vi.mocked(api.post).mockImplementationOnce(() => new Promise((resolve) => { finishAll = resolve; }));
    render(<RestoreBackupButton {...source} backupId="bak1" backupType="FULL" />);
    await userEvent.click(screen.getByRole("button", { name: "恢复" }));
    await userEvent.click(screen.getByRole("button", { name: "校验并生成步骤" }));
    await userEvent.click(screen.getByRole("button", { name: "仅文件" }));
    finishAll({ offlineRestore: plan });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(plan.commands.restore)).not.toBeInTheDocument();
  });
});

describe("RestoreBackupButton: copying the whole runbook", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.post).mockResolvedValue({ offlineRestore: plan });
  });

  it("identifies the recovery point and keeps manual actions out of executable lines", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    vi.mocked(api.post).mockResolvedValueOnce({ offlineRestore: {
      ...plan, component: "database", commands: { ...plan.commands, stopServices: null, startServices: null, verifyServices: "node verify.mjs" },
    } });
    render(<RestoreBackupButton {...source} backupId="bak1" backupType="DATABASE" />);
    await userEvent.click(screen.getByRole("button", { name: "恢复" }));
    const dialog = screen.getByRole("dialog");
    for (const part of ["数据库备份", "2026/05/29", source.filePath, source.note]) expect(dialog).toHaveTextContent(part);
    await userEvent.click(screen.getByRole("button", { name: "校验并生成步骤" }));
    expect(await screen.findAllByText(/需手动完成/)).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "复制命令" })).toHaveLength(3);
    await userEvent.click(screen.getByRole("button", { name: "复制全部步骤" }));
    const copied = String(writeText.mock.calls[0]![0]);
    expect(copied).not.toMatch(/# (\d)\. \1\./);
    expect(copied.split("\n").filter(line => line && !line.startsWith("#"))).toEqual([plan.commands.safetySnapshot, plan.commands.restore, "node verify.mjs"]);
    expect(copied).toContain("# 需手动完成");
  });

  it("copies every step at once, before the first one stops the app", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<RestoreBackupButton {...source} backupId="bak1" backupType="DATABASE" />);
    await userEvent.click(screen.getByRole("button", { name: "恢复" }));
    await userEvent.click(screen.getByRole("button", { name: "校验并生成步骤" }));

    expect(await screen.findByText(/第一步会停止本应用/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "复制全部步骤" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = String(writeText.mock.calls[0]![0]);
    expect(copied.split("\n").filter((line) => line.startsWith("# ")).map((line) => line.slice(0, 4))).toEqual(["# 1.", "# 2.", "# 3.", "# 4."]);
    for (const command of Object.values(plan.commands)) expect(copied).toContain(command);
    expect(copied.indexOf(plan.commands.stopServices)).toBeLessThan(copied.indexOf(plan.commands.restore));
    expect(await screen.findByRole("button", { name: "已复制全部步骤" })).toBeInTheDocument();
  });
});
