import { createRef } from "react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { formatDateTime } from "@/lib/datetime/format";
import { getActiveWorkSnapshot } from "@/lib/forms/active-work-guard";
import { ServerDetailsUnsavedProvider } from "../server-details-unsaved";
import { VpsBackupSection } from "../vps-backup-section";

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: async () => body };
}

function mockInitialLoad(fetchMock: ReturnType<typeof vi.fn>, schedules: unknown[] = [], records: unknown[] = [], canDownload = true) {
  fetchMock
    .mockResolvedValueOnce(jsonResponse({ schedules }))
    .mockResolvedValueOnce(jsonResponse({ records, canDownload }));
}

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const nightly = {
  id: "sch-1", name: "Nightly", cronExpression: "0 3 * * *", backupType: "nginx-config", status: "ACTIVE",
  paths: [], retentionDays: 7, lastRunAt: null, nextRunAt: null,
};
const olderRecord = {
  id: "rec-old", backupType: "nginx-config", status: "COMPLETED", fileSize: "1024", localPath: "backup.tar",
  createdAt: "2026-12-22T03:00:00Z", offsiteKey: null, errorMessage: null, durationMs: "1000",
};

describe("VpsBackupSection", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("shows the server error instead of hiding a failed load behind empty lists", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({ error: "Backup permission denied" }), { status: 403 })));
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });
    expect(await screen.findByText("Backup permission denied")).toBeInTheDocument();
  });

  it("protects an edited schedule on cancel, scope switch and closing details, using its opening values across polls", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [nightly], [{ ...olderRecord, status: "PENDING" }]);
    mockInitialLoad(fetchMock, [{ ...nightly, retentionDays: 8 }], [olderRecord]);
    vi.stubGlobal("fetch", fetchMock);
    const closeGuard = createRef<(close: () => void) => void>();
    const close = vi.fn();
    render(<ServerDetailsUnsavedProvider closeGuard={closeGuard}>
      <VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />
    </ServerDetailsUnsavedProvider>, { locale: "en" });
    fireEvent.click(await screen.findByRole("button", { name: "Edit backup schedule Nightly" }));
    expect(getActiveWorkSnapshot().dirtyForms).toBe(0);
    fireEvent.change(screen.getByLabelText("Retention days"), { target: { value: "8" } });
    fireEvent(document, new Event("visibilitychange"));
    await screen.findByText("Completed");
    expect(getActiveWorkSnapshot().dirtyForms).toBe(1);
    act(() => closeGuard.current?.(close));
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Retention days")).toHaveValue(8);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and leave" }));
    expect(screen.queryByLabelText("Retention days")).toBeNull();
    expect(getActiveWorkSnapshot().dirtyForms).toBe(0);
    act(() => closeGuard.current?.(close));
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps an editor accessible when a poll no longer lists its schedule", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [nightly], [{ ...olderRecord, status: "RUNNING" }]);
    mockInitialLoad(fetchMock, [{ ...nightly, id: "other", name: "Other" }], [olderRecord]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });
    fireEvent.click(await screen.findByRole("button", { name: "Edit backup schedule Nightly" }));
    fireEvent.change(screen.getByLabelText("Schedule name"), { target: { value: "Keep this draft" } });
    fireEvent(document, new Event("visibilitychange"));
    const other = await screen.findByRole("button", { name: "Edit backup schedule Other" });
    expect(screen.getByLabelText("Schedule name")).toHaveValue("Keep this draft");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard and leave" }));
    expect(other).toBeEnabled();
    expect(screen.queryByText("Nightly")).toBeNull();
  });

  it("clears a recovered poll error without hiding an action failure", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [nightly], [{ ...olderRecord, status: "PENDING" }]);
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "Write refused" }, false));
    fetchMock.mockResolvedValueOnce(jsonResponse({ schedules: [nightly] }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "Read failed" }, false));
    mockInitialLoad(fetchMock, [nightly], [olderRecord]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    await screen.findByText("Write refused");
    fireEvent(document, new Event("visibilitychange"));
    expect(await screen.findByText("Read failed")).toBeVisible();
    fireEvent(document, new Event("visibilitychange"));
    await screen.findByText("Completed");
    expect(screen.queryByText("Read failed")).toBeNull();
    expect(screen.getByText("Write refused")).toBeVisible();
  });

  it("renders schedule guidance and opens a labelled quick-create form", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });

    expect(await screen.findByText("No backup schedules")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Quick: Nginx daily 03:00" }));

    expect(screen.getByLabelText("Schedule name")).toHaveValue("Daily Nginx config backup");
    expect(screen.getByLabelText("Backup type")).toHaveValue("nginx-config");
    expect(screen.getByLabelText("Cron expression")).toHaveValue("0 3 * * *");
    expect(screen.queryByRole("button", { name: /Quick:/ })).toBeNull();
    const days = screen.getByLabelText("Retention days");
    fireEvent.change(days, { target: { value: "7.9" } });
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    fireEvent.change(days, { target: { value: "1e2" } });
    fetchMock.mockResolvedValueOnce(jsonResponse({}));
    mockInitialLoad(fetchMock);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(JSON.parse(fetchMock.mock.calls[2]?.[1].body ?? "{}").retentionDays).toBe(100));
  });

  it("deletes schedules only after an in-app confirmation", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [{ id: "sch-1", name: "Nightly", cronExpression: "0 3 * * *", backupType: "nginx-config", status: "ACTIVE", retentionDays: 7, lastRunAt: null, nextRunAt: null }]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });

    await screen.findByText("Nightly");
    fireEvent.click(screen.getByRole("button", { name: "Delete Nightly" }));
    expect(screen.getByRole("dialog", { name: "Delete backup schedule" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock
      .mockResolvedValueOnce(jsonResponse(undefined))
      .mockResolvedValueOnce(jsonResponse({ schedules: [] }))
      .mockResolvedValueOnce(jsonResponse({ records: [] }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/servers/srv-1/vps-backup/schedules/sch-1", expect.objectContaining({ method: "DELETE" })));
  });

  it("offers edit and pause actions, then patches the selected schedule", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [{ id: "sch-1", name: "Nightly", cronExpression: "0 3 * * *", backupType: "nginx-config", status: "ACTIVE", paths: [], retentionDays: 7, lastRunAt: null, nextRunAt: "2026-01-02T03:00:00Z" }]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });

    await screen.findByText("Nightly");
    expect(screen.getByRole("button", { name: "Edit backup schedule Nightly" })).toBeInTheDocument();

    fetchMock
      .mockResolvedValueOnce(jsonResponse(undefined))
      .mockResolvedValueOnce(jsonResponse({ schedules: [] }))
      .mockResolvedValueOnce(jsonResponse({ records: [] }));
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/servers/srv-1/vps-backup/schedules/sch-1",
      expect.objectContaining({ method: "PATCH" }),
    ));
  });

  it("keeps a pending save from closing the next schedule's editor", async () => {
    const schedules = ["First", "Second"].map(name => ({
      id: name, name, cronExpression: "0 3 * * *", backupType: "nginx-config", status: "ACTIVE",
      paths: [], retentionDays: 7, lastRunAt: null, nextRunAt: null,
    }));
    const fetchMock = vi.fn();
    const save = Promise.withResolvers<Response>();
    mockInitialLoad(fetchMock, schedules);
    fetchMock.mockReturnValueOnce(save.promise);
    mockInitialLoad(fetchMock, schedules);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });

    fireEvent.click(await screen.findByRole("button", { name: "Edit backup schedule First" }));
    fireEvent.change(screen.getByLabelText("Retention days"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    const editSecond = screen.getByRole("button", { name: "Edit backup schedule Second" });
    expect(editSecond).toBeDisabled();
    save.resolve(Response.json({}));
    await waitFor(() => expect(editSecond).toBeEnabled());
    fireEvent.click(editSecond);
    expect(screen.getByLabelText("Retention days")).toHaveValue(7);
  });

  it("opens an inline editor with the selected schedule values", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [{ id: "sch-1", name: "Nightly", cronExpression: "0 3 * * *", backupType: "custom", status: "PAUSED", paths: ["/srv/app"], retentionDays: 7, lastRunAt: null, nextRunAt: null }]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });

    await screen.findByText("Nightly");
    fireEvent.click(screen.getByRole("button", { name: "Edit backup schedule Nightly" }));

    expect(screen.getByRole("button", { name: "Save schedule" })).toBeInTheDocument();
    expect(screen.getByLabelText("Cron expression")).toHaveValue("0 3 * * *");
    expect(screen.getAllByLabelText("Paths to back up (one per line, for “Custom paths”)")[1]).toHaveValue("/srv/app");
    const days = screen.getByLabelText("Retention days");
    fireEvent.change(days, { target: { value: "366" } });
    expect(screen.getByRole("button", { name: "Save schedule" })).toBeDisabled();
    fireEvent.change(days, { target: { value: "" } });
    fetchMock.mockResolvedValueOnce(jsonResponse({}));
    mockInitialLoad(fetchMock);
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    await waitFor(() => expect(JSON.parse(fetchMock.mock.calls[2]?.[1].body ?? "{}").retentionDays).toBeNull());
  });

  it("shows a refused deletion in the dialog that asked for it", async () => {
    // The dialog stays open over the section, and the reason was written to the section's notice behind it.
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [{ id: "sch-1", name: "Nightly", cronExpression: "0 3 * * *", backupType: "nginx-config", status: "ACTIVE", retentionDays: 7, lastRunAt: null, nextRunAt: null }]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });
    await screen.findByText("Nightly");
    fireEvent.click(screen.getByRole("button", { name: "Delete Nightly" }));
    const dialog = screen.getByRole("dialog", { name: "Delete backup schedule" });

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "A backup of this schedule is still running" }, false));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A backup of this schedule is still running");
    expect(screen.getAllByText("A backup of this schedule is still running")).toHaveLength(1);

    // Opened again, the dialog does not carry the last refusal.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Nightly" }));
    expect(within(screen.getByRole("dialog", { name: "Delete backup schedule" })).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("quotes the sentence of a refused backup, not the name of its error", async () => {
    // Read by hand, a refusal showed its `error` field: "Forbidden" for a missing permission.
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });
    await screen.findByText("No backup schedules");

    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "FORBIDDEN", error: "Forbidden", message: "Missing permission: server:backup" }, false));
    fireEvent.click(screen.getByRole("button", { name: /Nginx config/ }));
    expect(await screen.findByText("Missing permission: server:backup")).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("lets the whole reason of a failed backup be read", async () => {
    const reason = "tar: /var/lib/docker/volumes/app_data/_data: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors";
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [], [{ id: "rec-1", backupType: "docker-volumes", status: "FAILED", fileSize: null, localPath: null, offsiteKey: null, errorMessage: reason, createdAt: "2026-01-01T00:00:00Z", durationMs: 1200 }]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });
    const line = await screen.findByText(/Cannot open: Permission denied/);
    // One cut line with no way to the rest; now it wraps, and scrolls when it is long.
    expect(line).not.toHaveClass("truncate");
    expect(line).toHaveClass("whitespace-pre-wrap", "break-words", "overflow-y-auto");
  });

  it.each([
    [null, null, "Failed", "Only the backup record"],
    ["local.tar", null, "Completed", "local archive"],
    [null, "remote.tar", "Completed", "offsite copy"],
    ["local.tar", "remote.tar", "Completed", "local archive, offsite copy"],
  ])("names the selected server, record and copies to remove (%s, %s)", async (localPath, offsiteKey, status, consequence) => {
    const fetchMock = vi.fn();
    const createdAt = "2026-04-08T00:00:00Z";
    mockInitialLoad(fetchMock, [], [{
      id: "rec-1", backupType: "nginx-config", status: status.toUpperCase(),
      fileSize: localPath || offsiteKey ? "2048" : null, localPath, offsiteKey, createdAt,
    }]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });
    fireEvent.click(await screen.findByRole("button", { name: "Delete backup record" }));
    const dialog = screen.getByRole("dialog", { name: "Delete backup record" });
    for (const value of ["Order DB", "Nginx config", formatDateTime(createdAt, "en"), status, consequence]) {
      expect(dialog).toHaveTextContent(value);
    }
    if (localPath || offsiteKey) expect(dialog).toHaveTextContent("2.0 KB");
    if (!localPath) expect(dialog).not.toHaveTextContent("local archive");
    if (!offsiteKey) expect(dialog).not.toHaveTextContent("offsite copy");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses accessible icon actions for completed records", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [], [{ id: "rec-1", backupType: "nginx-config", status: "COMPLETED", fileSize: "1024", localPath: "/tmp/a.tar", offsiteKey: null, errorMessage: null, createdAt: "2026-01-01T00:00:00Z", durationMs: "1000" }]);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });

    await screen.findByText("Completed");
    expect(screen.getByRole("link", { name: "Download backup record" })).toHaveAttribute("href", "/api/servers/srv-1/vps-backup/records/rec-1/download");
    expect(screen.getByRole("button", { name: "Delete backup record" })).toBeInTheDocument();
  });

  it("shows a completed record without a download link for a restricted account", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [], [{ id: "rec-1", backupType: "nginx-config", status: "COMPLETED", localPath: "/tmp/a.tar", createdAt: "2026-01-01T00:00:00Z" }], false);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage={false} />, { locale: "en" });
    await screen.findByText("Completed");
    expect(screen.queryByRole("link", { name: "Download backup record" })).not.toBeInTheDocument();
  });

  it("keeps manual backup triggers out of the read-only view", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage={false} />, { locale: "en" });

    await screen.findByText("No backup schedules");
    expect(screen.queryByText("Manual backup trigger")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Nginx configuration/ })).not.toBeInTheDocument();
  });
});

describe("VpsBackupSection schedules, like the platform's", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("checks the cron expression while it is typed and refuses to create one the scheduler cannot run", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock);
    vi.stubGlobal("fetch", fetchMock);
    render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });
    fireEvent.click(await screen.findByRole("button", { name: "Quick: Nginx daily 03:00" }));

    const cron = screen.getByLabelText("Cron expression");
    expect(cron).toHaveAccessibleDescription(/Preview: Every day at 3:00/);
    fireEvent.change(cron, { target: { value: "0 3 31 2 *" } });
    expect(cron).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    fireEvent.change(cron, { target: { value: "0 4 * * 1" } });
    expect(cron).not.toHaveAttribute("aria-invalid");
    expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
  });

  it.each([true, false])("opens an off-page last backup and returns to the same page (exists: %s)", async exists => {
    const fetchMock = vi.fn();
    const other = { ...olderRecord, id: "rec-current", status: "FAILED", errorMessage: "Current page" };
    fetchMock.mockResolvedValueOnce(jsonResponse({ schedules: [{ ...nightly, lastBackup: olderRecord }] }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ records: [], hasMore: true, canDownload: true }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ records: [other], canDownload: true }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ records: exists ? [olderRecord] : [], canDownload: false }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ records: [other], canDownload: true }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage={false} />, { locale: "en" });
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByText("Current page");
    fireEvent.click(screen.getByRole("button", { name: "Open this backup" }));
    expect(await screen.findByText(exists ? "Completed" : "This backup record no longer exists.")).toBeVisible();
    expect(Boolean(container.querySelector("#vps-backup-record-rec-old"))).toBe(exists);
    expect(screen.queryByRole("link", { name: "Download backup record" })).toBeNull();
    expect(fetchMock.mock.calls[3]![0]).toBe("/api/servers/srv-1/vps-backup/records?recordId=rec-old");
    fireEvent.click(screen.getByRole("button", { name: "Back to backup records" }));
    expect(await screen.findByText("Current page")).toBeVisible();
    expect(fetchMock.mock.calls[4]![0]).toBe("/api/servers/srv-1/vps-backup/records?page=2");
  });

  it("says how a schedule's last run ended and leads to its record", async () => {
    const fetchMock = vi.fn();
    mockInitialLoad(fetchMock, [{
      id: "sch-1", name: "Nightly", cronExpression: "0 3 * * *", backupType: "mysql", status: "ACTIVE", retentionDays: 7,
      lastRunAt: "2026-12-22T03:00:00Z", nextRunAt: "2026-12-23T03:00:00Z",
      lastBackup: { id: "rec-9", status: "FAILED", fileSize: null, createdAt: "2026-12-22T03:00:00Z", reason: "mysqldump: access denied" },
    }], [{ id: "rec-9", backupType: "mysql", status: "FAILED", fileSize: null, localPath: null, offsiteKey: null, errorMessage: "mysqldump: access denied", createdAt: "2026-12-22T03:00:00Z", durationMs: null }]);
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<VpsBackupSection serverId="srv-1" serverName="Order DB" canManage />, { locale: "en" });

    const line = (await screen.findByText(/Last backup \(.*\): failed: mysqldump: access denied/)).closest("p")!;
    const link = within(line).getByRole("link");
    expect(link).toHaveAttribute("href", "#vps-backup-record-rec-9");
    expect(container.querySelector("#vps-backup-record-rec-9")).not.toBeNull();
  });
});
