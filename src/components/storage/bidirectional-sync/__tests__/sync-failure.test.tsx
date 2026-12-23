import { fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { SyncJobList } from "../sync-job-list";

function showReport(error: string, locale: "zh" | "en" = "zh") {
	const job = {
		id: "job", name: "Photos", syncType: "BIDIRECTIONAL", status: "ERROR",
		sourceServer: { id: "a", name: "Shanghai", host: null }, targetServer: { id: "b", name: "Paris", host: null },
		sourcePath: "/a", targetPath: "/b", lastSyncAt: null, lastSyncResult: `Failed: ${error}`,
		cancelRequestedAt: null, schedule: null, deleteOrphans: false,
	};
	renderWithI18n(<SyncJobList
		jobs={[job]} loading={false} canManage={false} busyId={null} reportJobId={job.id}
		patchSchedule={vi.fn()} openEdit={vi.fn()} requestRun={vi.fn()} openPreview={vi.fn()} openReport={vi.fn()} onCancel={vi.fn()} onDelete={vi.fn()}
		report={{
			summary: { mode: "bidirectional", transferredFiles: 0, durationSec: 16, notes: [], legs: [] },
			history: [{ id: "run", status: "FAILED", durationMs: 15627, filesTransferred: 0, startedAt: "2026-12-20T00:00:00Z", errorMessage: error }],
			conflictHints: [],
		}}
	/>, { locale });
}

it("shows one measured duration and one localized SSH failure with the affected server", () => {
	showReport("[target] SSH handshake timed out");
	expect(screen.getByText(/目标服务器.*Paris.*SSH.*超时/)).toBeVisible();
	expect(screen.getAllByText(/16 秒/)).toHaveLength(1);
	expect(screen.queryByText(/ERROR|bidirectional/)).toBeNull();
	const detail = screen.getByText(/SSH handshake timed out/);
	expect(detail).not.toBeVisible();
	fireEvent.click(screen.getByText("技术详情"));
	expect(detail).toBeVisible();
});

it("does not guess a side for an older receipt", () => {
	showReport("SSH handshake timed out", "en");
	expect(screen.getByText(/SSH connection timed out.*both servers/)).toBeVisible();
});

it.each([["zh", /源端服务器 Shanghai 上的目录 \/srv\/photos 不存在/], ["en", /The source directory \/srv\/photos on Shanghai does not exist/]] as const)(
	"[P2-5] says a refused start in the reader's language (%s), whichever language the run stored", (locale, sentence) => {
		const stored = encodeStructuredMessage({ code: "backend.stored.sync.directoryMissing.source", params: { server: "Shanghai", directory: "/srv/photos", command: "", detail: "" } });
		const job = {
			id: "job", name: "Photos", syncType: "MIRROR", status: "ERROR",
			sourceServer: { id: "a", name: "Shanghai", host: null }, targetServer: { id: "b", name: "Paris", host: null },
			sourcePath: "/srv/photos", targetPath: "/b", lastSyncAt: null, lastSyncResult: "Failed: The source directory /srv/photos on Shanghai does not exist.",
			lastSyncError: stored, cancelRequestedAt: null, schedule: null, deleteOrphans: true,
		};
		renderWithI18n(<SyncJobList jobs={[job]} loading={false} canManage={false} busyId={null} reportJobId={null} report={null}
			patchSchedule={vi.fn()} openEdit={vi.fn()} requestRun={vi.fn()} openPreview={vi.fn()} openReport={vi.fn()} onCancel={vi.fn()} onDelete={vi.fn()} />, { locale });
		expect(screen.getByText(sentence)).toBeVisible();
		// Not the generic "check both servers" line of a failure that did not say where it happened.
		expect(screen.queryByText(/源服务器和目标服务器|both servers/)).toBeNull();
	});
