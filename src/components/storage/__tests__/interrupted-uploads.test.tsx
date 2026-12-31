import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

const route = vi.hoisted(() => ({ pathname: "/files" }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  usePathname: () => route.pathname,
}));

import { listInterruptedUploads } from "@/components/upload/interrupted-uploads";
import { STORAGE_UPLOAD_KEY } from "@/components/upload/chunked-upload-transport";
import { StorageUploadProvider, StorageUploadStatus } from "../storage-upload-provider";
import { StorageUploadQueue } from "../storage-upload-queue";
import { InterruptedQuickShares } from "../interrupted-uploads";
import { QuickShareProvider, useQuickShares } from "../quick-share-provider";

const CHUNK = 5 * 1024 * 1024;
const SCOPE = "user:team";
const video = (name = "holiday.mp4", lastModified = 1000, fill = 7) => new File([new Uint8Array(2 * CHUNK + 10).fill(fill)], name, { type: "video/mp4", lastModified });

/** The upload routes with one session; chunk `hold` never comes back, as when the page is closed while it is sent. */
function mockServer(options: { hold?: boolean } = {}) {
  const session = {
    id: "s1", status: "PENDING", totalSize: 2 * CHUNK + 10, totalChunks: 3, chunkSize: CHUNK, receivedChunks: [] as number[],
    storageNodeId: "node", relativePath: "videos/holiday.mp4", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), recoveryRequired: false,
  };
  const calls = { init: 0, chunks: [] as number[], completed: 0, deleted: 0, gone: false, shared: 0 };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    if (url.pathname === "/api/share-links") {
      calls.shared++;
      return Response.json({ token: "published", share: { id: "link", expiresAt: null } });
    }
    if (url.pathname === "/api/storage/upload/init") { calls.init++; return Response.json({ session }, { status: 201 }); }
    if (url.pathname.endsWith("/complete")) { calls.completed++; session.status = "COMPLETED"; return Response.json({ session, relativePath: session.relativePath, size: session.totalSize, storageNodeId: "node" }); }
    if (url.pathname.endsWith("/chunk")) {
      const index = Number(url.searchParams.get("index"));
      if (options.hold && index > 0) return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("gone", "AbortError"))));
      calls.chunks.push(index); session.receivedChunks = [...session.receivedChunks, index]; session.status = "UPLOADING";
      return Response.json({ session });
    }
    if (init?.method === "DELETE") { calls.deleted++; calls.gone = true; }
    return calls.gone && init?.method !== "DELETE" ? Response.json({ message: "gone" }, { status: 404 }) : Response.json({ session });
  }));
  return { session, calls, release: () => { options.hold = false; } };
}

/** An upload that stopped after its first part because the page went away. */
async function interruptedUpload(quickShare = false) {
  const server = mockServer({ hold: true });
  const queue = new StorageUploadQueue(SCOPE);
  queue.enqueue([{ file: video(), path: "videos/holiday.mp4", replace: false, quickShare }], "node");
  await vi.waitFor(() => expect(server.session.receivedChunks).toEqual([0]));
  queue.dispose();
  server.release();
  server.calls.chunks.length = 0;
  return server;
}
const panel = () => render(<StorageUploadProvider scope={SCOPE}><StorageUploadStatus /></StorageUploadProvider>);
function QuickShareResume() {
  const { queue, links, enqueue } = useQuickShares();
  return <>
    <InterruptedQuickShares queue={queue} nodes={[{ id: "node" }]} onShare={enqueue} />
    {links[0]?.url}
  </>;
}
const pick = async (file: File) => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.setup().upload(input, file);
};

beforeEach(() => {
  localStorage.clear();
  route.pathname = "/files";
  document.cookie = "csrf_token=token; path=/";
});
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("uploads cut off by a reload", () => {
  it("ignores malformed and finished markers and reaches the next page of resumable files", async () => {
    const key = (id: string) => STORAGE_UPLOAD_KEY + JSON.stringify([SCOPE, id]);
    localStorage.setItem(key("malformed"), "{");
    const saved = (id: string) => ({
      sessionId: id, relativePath: id, storageNodeId: "node", filename: id, lastModified: 1, size: 1,
    });
    for (let index = 0; index < 41; index++) {
      const id = index < 20 ? `finished-${index}` : `ready-${index}`;
      localStorage.setItem(key(id), JSON.stringify(saved(id)));
    }
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const id = String(input).split("/").at(-1)!;
      return Response.json({ session: {
        ...saved(id), id, totalSize: 1, totalChunks: 1, receivedChunks: [], expiresAt: new Date(Date.now() + 300_000).toISOString(),
        status: id.startsWith("finished-") ? "COMPLETED" : "UPLOADING",
      } });
    }));
    panel();
    const more = await screen.findByRole("button", { name: "查看更多中断的上传" });
    expect(screen.getAllByText(/^ready-/)).toHaveLength(20);
    await userEvent.setup().click(more);
    await waitFor(() => expect(screen.getAllByText(/^ready-/)).toHaveLength(21));
    expect(screen.queryByText(/^finished-/)).toBeNull();
    expect(localStorage).toHaveLength(42);
  });

  it("resumes with a public link only after an explicit choice on the share page", async () => {
    const { calls } = await interruptedUpload(true);
    render(<StorageUploadProvider scope={SCOPE}>
      <QuickShareProvider userId="user" teamId="team"><QuickShareResume /></QuickShareProvider>
    </StorageUploadProvider>);
    const user = userEvent.setup();
    const resume = await screen.findByRole("button", { name: "选择原文件，续传并分享" });
    expect(calls.shared).toBe(0);
    await user.click(resume);
    await pick(video());
    expect(await screen.findByText(/\/share\/published/)).toBeVisible();
    expect(calls).toMatchObject({ init: 1, chunks: [1, 2], completed: 1, shared: 1 });
    expect(localStorage).toHaveLength(0);
  });

  it("keeps ordinary uploads out of the public list and allows private continuation of a quick upload", async () => {
    await interruptedUpload();
    expect(await listInterruptedUploads(SCOPE, undefined, true)).toEqual([]);
    localStorage.clear();
    const { calls } = await interruptedUpload(true);
    panel();
    await userEvent.setup().click(await screen.findByRole("button", { name: "选择文件继续" }));
    await pick(video());
    await waitFor(() => expect(calls.completed).toBe(1));
    expect(calls.shared).toBe(0);
  });

  it("says how far one got, and sends only the rest once the same file is chosen, whatever name and date it has now", async () => {
    const user = userEvent.setup();
    const { calls } = await interruptedUpload();
    panel();
    expect(await screen.findByText("有 1 个文件没有传完")).toBeInTheDocument();
    expect(screen.getByText(/已传 33%/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "选择文件继续" }));
    await pick(video("holiday.mp4", 1000, 8));
    expect(await screen.findByRole("alert")).toHaveTextContent("这不是同一个文件");
    expect(calls.chunks).toEqual([]);

    await user.click(screen.getByRole("button", { name: "选择文件继续" }));
    await pick(video("1000012345.mp4", 999_999));
    await waitFor(() => expect(calls.completed).toBe(1));
    expect(calls).toMatchObject({ init: 1, chunks: [1, 2] });
    expect(await screen.findByText("已上传 1 个文件")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择文件继续" })).not.toBeInTheDocument();
  });

  it("gives the space back at once when it is discarded", async () => {
    const user = userEvent.setup();
    const { calls } = await interruptedUpload();
    panel();
    await user.click(await screen.findByRole("button", { name: "放弃" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "上传任务" })).not.toBeInTheDocument());
    expect(calls.deleted).toBe(1);
    expect(localStorage).toHaveLength(0);
  });

  it("lists neither another account's upload nor one that another tab is sending, and forgets one the server no longer has", async () => {
    const { calls } = await interruptedUpload();
    expect(await listInterruptedUploads("someone:else")).toEqual([]);
    vi.stubGlobal("navigator", { ...navigator, locks: { query: async () => ({ held: [{ name: "vch-upload:s1" }] }) } });
    expect(await listInterruptedUploads(SCOPE)).toEqual([]);
    vi.stubGlobal("navigator", { ...navigator, locks: { query: async () => ({ held: [] }) } });
    expect(await listInterruptedUploads(SCOPE)).toHaveLength(1);
    calls.gone = true;
    expect(await listInterruptedUploads(SCOPE)).toEqual([]);
    expect(localStorage).toHaveLength(0);
  });

  it("only asks about interrupted uploads when the panel can display them", async () => {
    await interruptedUpload();
    route.pathname = "/servers";
    vi.mocked(fetch).mockClear();
    const view = panel();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByText("有 1 个文件没有传完")).not.toBeInTheDocument();
    route.pathname = "/files";
    view.rerender(<StorageUploadProvider scope={SCOPE}><StorageUploadStatus /></StorageUploadProvider>);
    expect(await screen.findByText("有 1 个文件没有传完")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledOnce();
  });
});
