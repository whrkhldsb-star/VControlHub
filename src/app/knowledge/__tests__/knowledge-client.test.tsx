import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tests for the knowledge-base client.
 *
 * The properties worth pinning:
 *
 * 1. **Deleting the selected base re-points the selection.** `loadBases` checks
 *    whether the current `selectedId` still exists and falls back to the first
 *    remaining base. Without that, the page would keep requesting a base that is
 *    gone and sit on a permanent error.
 *
 * 2. **Destructive actions are staged behind ConfirmDialog**, and every id is
 *    passed through `encodeURIComponent` — these ids reach the API as query
 *    parameters (`?documentId=…`), so raw interpolation would let an id
 *    containing `&` graft on another parameter.
 *
 * 3. **`canManage` gates the writes in the handler, not only in the markup.** A
 *    read-only viewer must not be able to reach a delete even programmatically.
 */
const mocks = vi.hoisted(() => ({ addToast: vi.fn() }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api }));
vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/toast-provider", () => ({ useToast: () => ({ addToast: mocks.addToast }) }));
// Interpolate the vars: several aria-labels are only distinguishable by them
// (`deleteBaseAria` includes the base name), and dropping them makes every row's
// label identical.
const i18n = {
  t: (key: string, vars?: Record<string, string | number>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
  locale: "zh" as const,
  setLocale: () => {},
};
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => i18n }));

import { KnowledgeClient } from "../knowledge-client";

const bases = [
  { id: "kb_1", name: "runbooks", description: null, documentCount: 2, chunkCount: 10, updatedAt: "2026-08-31T00:00:00.000Z" },
  { id: "kb_2", name: "policies", description: null, documentCount: 1, chunkCount: 4, updatedAt: "2026-08-31T00:00:00.000Z" },
];
const documents = [
  { id: "doc_1", title: "restart nginx", sourceType: "TEXT", status: "READY", chunkCount: 3, updatedAt: "2026-08-31T00:00:00.000Z" },
];

function seed(overrides: { bases?: unknown[]; documents?: unknown[] } = {}) {
  api.get.mockImplementation(async (url: string) => {
    const u = String(url);
    if (u.startsWith("/api/knowledge/")) {
      return { knowledgeBase: { documents: overrides.documents ?? documents } };
    }
    return { knowledgeBases: overrides.bases ?? bases };
  });
}

function renderClient(canManage = true) {
  return render(<KnowledgeClient canManage={canManage} />);
}

describe("KnowledgeClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.get.mockReset();
    api.post.mockReset().mockResolvedValue({});
    api.delete.mockReset().mockResolvedValue({});
    seed();
  });

  it("loads the base list and selects the first one on mount", async () => {
    renderClient();
    await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
    expect(api.get).toHaveBeenCalledWith("/api/knowledge", { signal: expect.any(AbortSignal) });
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith("/api/knowledge/kb_1", { signal: expect.any(AbortSignal) }),
    );
  });

  it("[G-10] opens on the first enabled base when the first in the list is disabled", async () => {
    seed({ bases: [{ ...bases[0], isActive: false }, bases[1]] });
    renderClient();
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith("/api/knowledge/kb_2", { signal: expect.any(AbortSignal) }),
    );
    expect(api.get).not.toHaveBeenCalledWith("/api/knowledge/kb_1", expect.anything());
  });

  it("reads each list once, also when the translator settles after the first paint", async () => {
    // The documents were asked for again whenever the translator changed, as it does once the catalog arrives.
    const view = renderClient();
    await waitFor(() => expect(screen.getByText("restart nginx")).toBeInTheDocument());
    const original = i18n.t;
    i18n.t = (key, vars) => original(key, vars);
    try {
      view.rerender(<KnowledgeClient canManage />);
      await waitFor(() => expect(screen.getByText("restart nginx")).toBeInTheDocument());
      const requested = (url: string) => api.get.mock.calls.filter(([called]) => called === url).length;
      expect(requested("/api/knowledge")).toBe(1);
      expect(requested("/api/knowledge/kb_1")).toBe(1);
    } finally {
      i18n.t = original;
    }
  });

  it("asks for a document that was never indexed to be deleted and uploaded again", async () => {
    seed({ documents: [{ id: "doc_2", title: "half uploaded", sourceType: "TEXT", status: "FAILED", chunkCount: 0, updatedAt: "2026-08-31T00:00:00.000Z" }] });
    renderClient();
    await waitFor(() => expect(screen.getByText("half uploaded")).toBeInTheDocument());
    expect(screen.getByText(/knowledgePage\.documentFailed/)).toBeInTheDocument();
    expect(screen.queryByText(/common\.status\.failed/)).not.toBeInTheDocument();
  });

  it("percent-encodes the base id in the detail request", async () => {
    // The id lands in a path segment; an unencoded one could escape it.
    seed({
      bases: [{ id: "kb/1 odd", name: "odd", description: null, documentCount: 0, chunkCount: 0, updatedAt: "2026-08-31T00:00:00.000Z" }],
    });
    renderClient();
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith("/api/knowledge/kb%2F1%20odd", { signal: expect.any(AbortSignal) }),
    );
  });

  it("surfaces a load failure instead of rendering an empty page", async () => {
    api.get.mockRejectedValue(new Error("database unavailable"));
    renderClient();
    await waitFor(() => expect(screen.getByText(/database unavailable/)).toBeInTheDocument());
  });

  describe("destructive actions", () => {
    it("stages a base deletion rather than deleting on the first click", async () => {
      renderClient();
      await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
      api.delete.mockClear();
      fireEvent.click(screen.getByLabelText("knowledgePage.deleteBaseAria:runbooks"));
      expect(api.delete).not.toHaveBeenCalled();
    });

    it("re-points the selection when the deleted base was the selected one", async () => {
      // Otherwise the page keeps requesting a base that no longer exists.
      renderClient();
      await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText("knowledgePage.deleteBaseAria:runbooks"));
      // After the delete the list only has kb_2 left.
      api.get.mockImplementation(async (url: string) => {
        const u = String(url);
        if (u.startsWith("/api/knowledge/")) return { knowledgeBase: { documents: [] } };
        return { knowledgeBases: [bases[1]] };
      });
      fireEvent.click(await screen.findByRole("button", { name: /confirmDelete|common\.confirmDelete/ }));
      await waitFor(() =>
        expect(api.delete).toHaveBeenCalledWith("/api/knowledge?id=kb_1"),
      );
      await waitFor(() =>
        expect(api.get).toHaveBeenCalledWith("/api/knowledge/kb_2", { signal: expect.any(AbortSignal) }),
      );
    });
  });

  it("shows a failed deletion in the confirmation dialog, where the person is looking", async () => {
    // The reason was written into a notice at the foot of the page, behind the dialog, which stayed open as if
    // nothing had happened.
    renderClient();
    await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
    api.delete.mockRejectedValue(new Error("知识库正在被 AI 会话使用"));
    fireEvent.click(screen.getByLabelText("knowledgePage.deleteBaseAria:runbooks"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "common.confirmDelete" }));
    expect(await within(dialog).findByText("知识库正在被 AI 会话使用")).toBeInTheDocument();

    // Cancelling leaves nothing of it behind, on the page or in the next dialog.
    fireEvent.click(within(dialog).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText("知识库正在被 AI 会话使用")).not.toBeInTheDocument();

    // The same for a document.
    fireEvent.click(screen.getByRole("button", { name: "knowledgePage.delete" }));
    const documentDialog = await screen.findByRole("dialog");
    expect(within(documentDialog).queryByText("知识库正在被 AI 会话使用")).not.toBeInTheDocument();
    fireEvent.click(within(documentDialog).getByRole("button", { name: "common.confirmDelete" }));
    expect(await within(documentDialog).findByText("知识库正在被 AI 会话使用")).toBeInTheDocument();
  });

  it("keeps the open base's documents when another base is deleted", async () => {
    // They were cleared and never loaded again (the selection did not change).
    renderClient();
    await waitFor(() => expect(screen.getByText("restart nginx")).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText("knowledgePage.deleteBaseAria:policies"));
    api.get.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.startsWith("/api/knowledge/")) return { knowledgeBase: { documents } };
      return { knowledgeBases: [bases[0]] };
    });
    fireEvent.click(await screen.findByRole("button", { name: /confirmDelete|common\.confirmDelete/ }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/knowledge?id=kb_2"));
    await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith("success", "knowledgePage.baseDeleted"));
    expect(screen.getByText("restart nginx")).toBeInTheDocument();
  });

  it("searches on Enter, and says so when nothing matches", async () => {
    // Enter in the query box did nothing, and a search without hits left the panel as it was.
    renderClient();
    await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
    api.post.mockResolvedValue({ hits: [] });
    const box = screen.getByRole("searchbox", { name: "knowledgePage.queryLabel" });
    fireEvent.change(box, { target: { value: "restore postgres" } });
    fireEvent.submit(box.closest("form")!);
    await waitFor(() => expect(screen.getByText("knowledgePage.noHits")).toBeInTheDocument());
    expect(api.post).toHaveBeenCalledWith("/api/knowledge", expect.objectContaining({ action: "search" }));

    api.post.mockResolvedValue({ hits: [{ knowledgeBaseName: "runbooks", documentTitle: "restore", chunkIndex: 2, score: 7, content: "pg_restore …" }] });
    fireEvent.submit(box.closest("form")!);
    await waitFor(() => expect(screen.getByText("knowledgePage.hitScore:7")).toBeInTheDocument());
    expect(screen.queryByText("knowledgePage.noHits")).not.toBeInTheDocument();
  });

  it("empties the document list as soon as another base is chosen", async () => {
    // The previous base's documents stayed under the new base's name until the new list arrived.
    renderClient();
    await waitFor(() => expect(screen.getByText("restart nginx")).toBeInTheDocument());
    api.get.mockImplementation(() => new Promise(() => undefined));
    fireEvent.click(screen.getByText("policies"));
    expect(screen.queryByText("restart nginx")).not.toBeInTheDocument();
  });

  it("hides the delete affordance from a caller who cannot manage", async () => {
    renderClient(false);
    await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
    expect(screen.queryByLabelText("knowledgePage.deleteBaseAria:runbooks")).toBeNull();
  });

  it("shows a read-only empty state when no bases exist and the viewer cannot manage", async () => {
    seed({ bases: [] });
    renderClient(false);
    await waitFor(() => expect(screen.getByText("knowledgePage.emptyBasesReadOnly")).toBeInTheDocument());
    expect(screen.queryByText("knowledgePage.emptyBases")).not.toBeInTheDocument();
  });

  it("labels every field it asks for, and says which base a document goes into", async () => {
    renderClient();
    await waitFor(() => expect(screen.getByText("knowledgePage.ingestTarget:runbooks")).toBeInTheDocument());
    // Each had only a placeholder: gone once something was typed.
    for (const label of ["knowledgePage.namePlaceholder", "knowledgePage.descPlaceholder", "knowledgePage.docTitlePlaceholder", "knowledgePage.docContentLabel", "knowledgePage.queryLabel"]) {
      expect(screen.getByLabelText(label)).toBeInTheDocument();
    }
    // The dry run's scope is said: the chosen base.
    expect(screen.getByText("knowledgePage.searchScope:runbooks")).toBeInTheDocument();
  });

  it("asks for a base before a document, and searches every base while none exists", async () => {
    seed({ bases: [] });
    renderClient();
    await waitFor(() => expect(screen.getByText("knowledgePage.ingestNeedsBase")).toBeInTheDocument());
    expect(screen.getByLabelText("knowledgePage.docTitlePlaceholder")).toBeDisabled();
    expect(screen.getByText("knowledgePage.searchScopeAll")).toBeInTheDocument();
  });

  it("says a refused create in the panel it was asked from", async () => {
    renderClient();
    await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
    api.post.mockRejectedValue(new Error("A knowledge base with this name exists"));
    fireEvent.change(screen.getByLabelText("knowledgePage.namePlaceholder"), { target: { value: "runbooks" } });
    fireEvent.click(screen.getByRole("button", { name: "knowledgePage.create" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A knowledge base with this name exists");
    // In the bases panel, above its fields, not at the foot of the page.
    expect(alert.compareDocumentPosition(screen.getByLabelText("knowledgePage.namePlaceholder")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(alert.compareDocumentPosition(screen.getByLabelText("knowledgePage.queryLabel")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("KnowledgeClient — S1-P2-9", () => {
  const post = () => api.post.mock.calls.filter(([url]) => url === "/api/knowledge").map(([, body]) => body);

  beforeEach(() => {
    vi.clearAllMocks();
    api.get.mockReset();
    api.post.mockReset().mockResolvedValue({});
    api.delete.mockReset().mockResolvedValue({});
    seed();
  });

  it("asks an account working across all customers whose base it is, and sends that customer", async () => {
    render(<KnowledgeClient canManage needsCustomer customers={[{ id: "team_a", name: "Acme" }, { id: "team_b", name: "Globex" }]} />);
    await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("knowledgePage.namePlaceholder"), { target: { value: "Ops" } });
    // No customer chosen yet: it cannot be created.
    expect(screen.getByRole("button", { name: "knowledgePage.create" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("knowledgePage.customerLabel"), { target: { value: "team_b" } });
    fireEvent.click(screen.getByRole("button", { name: "knowledgePage.create" }));
    await waitFor(() => expect(post()).toContainEqual({ action: "create_base", name: "Ops", teamId: "team_b" }));
  });

  it("says a customer must be selected first when there is none to choose from", async () => {
    render(<KnowledgeClient canManage needsCustomer />);
    await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
    expect(screen.getByText("knowledgePage.customerRequired")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("knowledgePage.namePlaceholder"), { target: { value: "Ops" } });
    expect(screen.getByRole("button", { name: "knowledgePage.create" })).toBeDisabled();
  });

  it("reads a text file into the document form and refuses other files", async () => {
    renderClient();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/knowledge/kb_1", { signal: expect.any(AbortSignal) }));
    const input = document.querySelector("[data-knowledge-upload]") as HTMLInputElement;
    expect(input.accept).toBe(".txt,.md,.markdown,.json,.yaml,.yml");
    const file = new File(["# Restart nginx\n\nsystemctl reload nginx\n"], "restart-nginx.md", { type: "text/markdown" });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect((screen.getByLabelText("knowledgePage.docContentLabel") as HTMLTextAreaElement).value).toContain("systemctl reload nginx"));
    expect((screen.getByLabelText("knowledgePage.docTitlePlaceholder") as HTMLInputElement).value).toBe("restart-nginx");
    fireEvent.change(input, { target: { files: [new File(["%PDF-1.7"], "report.pdf")] } });
    await waitFor(() => expect(screen.getByText(/knowledgePage.uploadUnsupported/)).toBeInTheDocument());
  });

  it("tells that a pasted text was already there instead of counting it as added", async () => {
    seed();
    api.post.mockResolvedValue({ duplicate: true, chunkCount: 3, document: { id: "doc_1", title: "restart nginx" } });
    renderClient();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/knowledge/kb_1", { signal: expect.any(AbortSignal) }));
    fireEvent.change(screen.getByLabelText("knowledgePage.docTitlePlaceholder"), { target: { value: "again" } });
    fireEvent.change(screen.getByLabelText("knowledgePage.docContentLabel"), { target: { value: "same text" } });
    fireEvent.click(screen.getByRole("button", { name: "knowledgePage.ingest" }));
    await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith("info", "knowledgePage.duplicate:restart nginx"));
    expect(mocks.addToast).not.toHaveBeenCalledWith("success", expect.stringContaining("knowledgePage.ingested"));
  });

  it("marks a disabled base, offers to enable it again and holds back documents for it", async () => {
    seed({ bases: [{ id: "kb_1", name: "runbooks", description: "ops notes", documentCount: 2, chunkCount: 10, updatedAt: "2026-08-31T00:00:00.000Z", isActive: false }] });
    renderClient();
    await waitFor(() => expect(screen.getByText("knowledgePage.disabledBadge")).toBeInTheDocument());
    expect(screen.getByText("ops notes")).toBeInTheDocument();
    expect(screen.getByText("knowledgePage.ingestDisabledBase:runbooks")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "knowledgePage.enableBaseAria:runbooks" }));
    await waitFor(() => expect(post()).toContainEqual({ action: "update_base", knowledgeBaseId: "kb_1", isActive: true }));
  });

  it("renames a base", async () => {
    renderClient();
    await waitFor(() => expect(screen.getByText("runbooks")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "knowledgePage.editBaseAria:runbooks" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("knowledgePage.namePlaceholder"), { target: { value: "Runbooks 2026" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "common.saveChanges" }));
    await waitFor(() => expect(post()).toContainEqual({ action: "update_base", knowledgeBaseId: "kb_1", name: "Runbooks 2026", description: null }));
  });

  it("keeps an unread document read-only until retry loads the original", async () => {
    seed();
    api.post.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ document: { title: "Doc", content: "Original" } });
    renderClient();
    fireEvent.click(await screen.findByRole("button", { name: "knowledgePage.editDocumentAria:restart nginx" }));
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByText("offline");
    expect(dialog.getByLabelText("knowledgePage.docTitlePlaceholder")).toHaveAttribute("readonly");
    expect(dialog.getByLabelText("knowledgePage.docContentLabel")).toHaveAttribute("readonly");
    expect(dialog.getByRole("button", { name: "common.saveChanges" })).toBeDisabled();
    fireEvent.click(dialog.getByRole("button", { name: "common.retry" }));
    expect(await dialog.findByDisplayValue("Original")).not.toHaveAttribute("readonly");
  });

  it("opens a document with its content and saves only what changed", async () => {
    seed();
    api.post.mockImplementation(async (_url: string, body: { action: string }) => {
      if (body?.action === "get_document") return { document: { id: "doc_1", title: "restart nginx", content: "systemctl restart nginx" } };
      if (body?.action === "update_document") return { document: { id: "doc_1" }, chunkCount: 1, changed: true };
      throw new Error("Unexpected knowledge action");
    });
    renderClient();
    await waitFor(() => expect(screen.getByText("restart nginx")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "knowledgePage.editDocumentAria:restart nginx" }));
    const dialog = await screen.findByRole("dialog");
    const content = within(dialog).getByLabelText("knowledgePage.docContentLabel") as HTMLTextAreaElement;
    await waitFor(() => expect(content.value).toBe("systemctl restart nginx"));
    // Nothing changed yet: nothing to save.
    expect(within(dialog).getByRole("button", { name: "common.saveChanges" })).toBeDisabled();
    fireEvent.change(content, { target: { value: "systemctl reload nginx" } });
    // Escape asks first: the text typed here is nowhere else.
    fireEvent.keyDown(window, { key: "Escape" });
    const question = (await screen.findAllByRole("dialog")).at(-1)!;
    expect(question).not.toBe(dialog);
    fireEvent.click(within(question).getAllByRole("button")[0]!);
    expect(content.value).toBe("systemctl reload nginx");
    fireEvent.click(within(dialog).getByRole("button", { name: "common.saveChanges" }));
    await waitFor(() => expect(post()).toContainEqual({ action: "update_document", documentId: "doc_1", content: "systemctl reload nginx" }));
  });

  it("lets a reader view a document without offering to change it", async () => {
    seed();
    api.post.mockResolvedValue({ document: { id: "doc_1", title: "restart nginx", content: "systemctl restart nginx" } });
    renderClient(false);
    await waitFor(() => expect(screen.getByText("restart nginx")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "knowledgePage.viewDocumentAria:restart nginx" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect((within(dialog).getByLabelText("knowledgePage.docContentLabel") as HTMLTextAreaElement).value).toBe("systemctl restart nginx"));
    expect(within(dialog).getByLabelText("knowledgePage.docContentLabel")).toHaveAttribute("readonly");
    expect(within(dialog).queryByRole("button", { name: "common.saveChanges" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /knowledgePage.editBaseAria/ })).not.toBeInTheDocument();
  });
});
