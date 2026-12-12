import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StorageUploadQueue, type UploadState } from "../storage-upload-queue";

const threshold = 5 * 1024 * 1024;
const destination = "docs/report.bin";
const request = (size = threshold) => ({
  file: new File([new Uint8Array(size)], "report.bin", { lastModified: 123 }),
  path: destination,
  replace: false,
});
const queues: StorageUploadQueue[] = [];

function start(upload = request()) {
  const queue = new StorageUploadQueue("user:team");
  queues.push(queue);
  const [id] = queue.enqueue([upload], "node");
  const settled = async (state: UploadState) => {
    await vi.waitFor(() => {
      expect(queue.isSettling(id!)).toBe(false);
      expect(queue.getSnapshot()[0]?.state).toBe(state);
    });
    return queue.getSnapshot()[0]!;
  };
  return { queue, id: id!, settled };
}

/** Exercise the actual queue, fingerprint, HTTP error decoding, transport and persistence. */
function mockServer() {
  const sessions = new Map<string, {
    id: string; totalSize: number; totalChunks: number; chunkSize: number; receivedChunks: number[];
    status: string; relativePath: string; storageNodeId: string; recoveryRequired?: boolean;
  }>();
  const init: { totalSize: number; refuseExisting: boolean }[] = [];
  const forms: FormData[] = [];
  const chunks: string[] = [];
  const completions: string[] = [];
  const lookups: string[] = [];
  const failures: Response[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    if (url.pathname === "/api/storage/local") {
      const form = options!.body as FormData;
      forms.push(form);
      return Response.json({ relativePath: destination, size: (form.get("file") as File).size });
    }
    if (url.pathname === "/api/storage/upload/init") {
      const body = JSON.parse(String(options?.body));
      init.push(body);
      const session = { ...body, id: String(init.length), receivedChunks: [], status: "PENDING",
        chunkSize: threshold, totalChunks: Math.ceil(body.totalSize / threshold) };
      sessions.set(session.id, session);
      return Response.json({ session }, { status: 201 });
    }
    const [, id, action] = url.pathname.match(/^\/api\/(?:images|storage)\/upload\/(\d+)(?:\/(chunk|complete))?$/)!;
    const session = sessions.get(id!)!;
    if (action === "chunk") {
      chunks.push(session.id);
      session.receivedChunks.push(Number(url.searchParams.get("index")));
      session.status = "UPLOADING";
    } else if (action === "complete") {
      completions.push(session.id);
      const failure = failures.shift();
      if (failure) return failure;
      session.status = "COMPLETED";
      return Response.json({ session, relativePath: destination, size: session.totalSize, storageNodeId: "node" });
    } else {
      if (options?.method === "DELETE") throw new Error("Deleted recovery evidence");
      lookups.push(session.id);
    }
    return Response.json({ session });
  });
  vi.stubGlobal("fetch", fetcher);
  return { sessions, init, forms, chunks, completions, lookups, failures };
}

const conflict = (code: string, fields = {}) => Response.json({ code, message: "conflict", ...fields }, { status: 409 });

beforeEach(() => {
  localStorage.clear();
  document.cookie = "csrf_token=token; path=/";
});
afterEach(() => {
  for (const queue of queues.splice(0)) queue.dispose();
  localStorage.clear();
  document.cookie = "csrf_token=; path=/; max-age=0";
  vi.unstubAllGlobals();
});

describe("chunked storage uploads through the browser queue", () => {
  it("keeps 409 UPLOAD_OUTCOME_UNKNOWN until an explicit retry can start a fresh session", async () => {
    const server = mockServer();
    server.failures.push(conflict("UPLOAD_OUTCOME_UNKNOWN"));
    const { id, queue, settled } = start();
    expect(await settled("unknown")).toMatchObject({ error: "storageUpload.unknown" });
    queue.resume(id);
    expect(server.completions).toEqual(["1"]);
    expect(localStorage.length).toBe(1);

    const previous = server.sessions.get("1")!;
    previous.status = "FINALIZING";
    queue.retryUnknown(id);
    expect(await settled("unknown")).toMatchObject({ error: "storageUpload.finalizing" });
    expect(server.init).toHaveLength(1);
    expect(server.completions).toEqual(["1"]);
    previous.status = "FAILED";
    previous.recoveryRequired = true;
    queue.retryUnknown(id);
    await settled("success");
    expect(server.lookups).toEqual(["1", "1"]);
    expect(server.init.map(body => body.refuseExisting)).toEqual([true, false]);
    expect(server.chunks).toEqual(["1", "2"]);
    expect(server.completions).toEqual(["1", "2"]);
    expect(localStorage.length).toBe(0);
  });

  it("reconciles a committed session without another init, chunk or complete", async () => {
    const server = mockServer();
    server.failures.push(conflict("UPLOAD_OUTCOME_UNKNOWN"));
    const { queue, id, settled } = start();
    await settled("unknown");
    server.sessions.get("1")!.status = "COMPLETED";
    queue.retryUnknown(id);
    await settled("success");
    expect(server.lookups).toEqual(["1"]);
    expect(server.init).toHaveLength(1);
    expect(server.completions).toEqual(["1"]);
    expect(localStorage.length).toBe(0);
  });

  it("keeps a generic 409 as a single failure and restores a guarded session across queues", async () => {
    const server = mockServer();
    server.failures.push(conflict("CONFLICT"));
    const upload = request();
    const first = start(upload);
    expect(await first.settled("error")).toMatchObject({ error: "conflict" });
    expect(server.completions).toEqual(["1"]);
    first.queue.dispose();
    await start(upload).settled("success");
    expect(server.init).toHaveLength(1);
    expect(server.init[0]?.refuseExisting).toBe(true);
    expect(server.chunks).toEqual(["1"]);
    expect(server.completions).toEqual(["1", "1"]);
  });

  it("never adopts a replacement session for a new create-only request", async () => {
    const server = mockServer();
    server.failures.push(conflict("CONFLICT"));
    const upload = request();
    const first = start({ ...upload, replace: true });
    await first.settled("error");
    first.queue.dispose();
    await start(upload).settled("success");
    expect(server.init.map(body => body.refuseExisting)).toEqual([false, true]);
    expect(server.completions).toEqual(["1", "2"]);
  });

  it("only retries an occupied name with replacement consent", async () => {
    const server = mockServer();
    server.failures.push(conflict("CONFLICT", { details: { targetExists: true } }));
    const { queue, id, settled } = start();
    expect(await settled("error")).toMatchObject({ conflict: true, error: "storageUpload.exists" });
    server.sessions.get("1")!.status = "FAILED";
    queue.resume(id);
    await settled("success");
    expect(server.init.map(body => body.refuseExisting)).toEqual([true, false]);
  });

  it.each([threshold - 1, threshold, threshold + 1])("preserves create-only intent at %i bytes", async size => {
    const server = mockServer();
    await start(request(size)).settled("success");
    if (size < threshold) {
      expect(server.forms[0]?.get("ifExists")).toBe("fail");
      expect(server.init).toHaveLength(0);
    } else {
      expect(server.forms).toHaveLength(0);
      expect(server.init).toMatchObject([{ totalSize: size, refuseExisting: true }]);
      expect(server.chunks).toHaveLength(Math.ceil(size / threshold));
    }
  });
});
