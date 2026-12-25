import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const post = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", async (original) => ({
  ...await original<typeof import("@/lib/http/api-client")>(), api: { post },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { CreateBackupForm } from "../create-backup-form";

async function submit() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "创建并执行" }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("CreateBackupForm", () => {
  beforeEach(() => {
    post.mockReset();
    refresh.mockReset();
  });

  it("keeps the chosen type and the note when the backup could not start", async () => {
    // React clears the fields of a form whose action has answered, a refusal included: the type went back
    // to "database", and pressing the button again started a backup of another kind than the one chosen.
    post.mockRejectedValue(new Error("已有备份正在执行，请稍后再试"));
    renderWithI18n(<CreateBackupForm />);
    fireEvent.change(screen.getByLabelText("备份类型"), { target: { value: "FULL" } });
    fireEvent.change(screen.getByLabelText("备份备注"), { target: { value: "升级前" } });
    await submit();

    expect(await screen.findByText("已有备份正在执行，请稍后再试")).toBeInTheDocument();
    expect(screen.getByLabelText("备份类型")).toHaveValue("FULL");
    expect(screen.getByLabelText("备份备注")).toHaveValue("升级前");

    await submit();
    expect(post).toHaveBeenNthCalledWith(2, "/api/backups", { type: "FULL", note: "升级前" });
  });

  it("starts over after a backup was created", async () => {
    post.mockImplementation(async () => ({ success: true }));
    renderWithI18n(<CreateBackupForm />);
    fireEvent.change(screen.getByLabelText("备份类型"), { target: { value: "FULL" } });
    fireEvent.change(screen.getByLabelText("备份备注"), { target: { value: "升级前" } });
    await submit();
    expect(refresh).toHaveBeenCalled();
    expect(screen.getByLabelText("备份类型")).toHaveValue("DATABASE");
    expect(screen.getByLabelText("备份备注")).toHaveValue("");
  });
});

describe("CreateBackupForm: a queued backup is said to be queued", () => {
  beforeEach(() => {
    post.mockReset();
    refresh.mockReset();
  });

  it("says the backup was queued and links to its task", async () => {
    // The button reads "create and execute", but the action only queues: an emptied form was all the feedback.
    post.mockImplementation(async () => ({ success: true, taskId: "job:job_42" }));
    renderWithI18n(<CreateBackupForm />);
    await submit();

    const notice = await screen.findByTestId("backup-queued-notice");
    expect(notice).toHaveTextContent("备份已排队，将在后台执行；下方记录会自动更新。");
    expect(screen.getByRole("link", { name: "打开任务" })).toHaveAttribute("href", "/operation-tasks?task=job%3Ajob_42");
    // And as a toast, in view wherever the page was scrolled to.
    expect(screen.getByText("备份已排队，将在后台执行")).toBeInTheDocument();
  });

  it("leaves the task link out for an account that cannot open the task centre", async () => {
    post.mockImplementation(async () => ({ success: true, taskId: "job:job_42" }));
    renderWithI18n(<CreateBackupForm canReadTasks={false} />);
    await submit();
    expect(await screen.findByTestId("backup-queued-notice")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "打开任务" })).not.toBeInTheDocument();
  });

  it("says nothing about a queue when the backup could not start", async () => {
    post.mockRejectedValue(new Error("已有备份正在执行，请稍后再试"));
    renderWithI18n(<CreateBackupForm />);
    await submit();
    expect(screen.queryByTestId("backup-queued-notice")).not.toBeInTheDocument();
  });
});

describe("CreateBackupForm: a double click", () => {
  beforeEach(() => {
    post.mockReset();
    refresh.mockReset();
  });

  it("[P2-3] sends one request: the button is busy from the first click on", async () => {
    let answer!: (value: unknown) => void;
    post.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    renderWithI18n(<CreateBackupForm />);
    const button = screen.getByRole("button", { name: "创建并执行" });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "执行中…" })).toBeDisabled();
    await act(async () => { answer({ taskId: "job:1" }); });
  });
});
