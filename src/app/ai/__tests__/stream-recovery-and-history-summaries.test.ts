import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mergeTranscriptAfterError } from "@/app/ai/hooks/use-ai-chat-stream";
import { summarizeActionResult, summarizeToolData } from "@/app/ai/ai-hosted-action-utils";
import type { Message } from "@/app/ai/ai-types";

beforeEach(() => {
  vi.resetAllMocks();
});

/* ── S1-P1-6 (client half) ──────────────────────────────────────────── */

describe("S1-P1-6 / polish: a failed stream keeps the steps the server saved", () => {
  const message = (id: string, role: string, content: string): Message => ({
    id, conversationId: "c", role, content, reasoningContent: null, imageUrls: "[]", model: null, inputTokens: null, outputTokens: null, latencyMs: null, createdAt: "",
  });
  const error = message("stream-error-1", "assistant", "Network error");

  it("puts the server's transcript first, then the error", () => {
    const server = [message("u", "user", "check disk"), message("a1", "assistant", "Checking."), message("t1", "tool", "{}")];
    expect(mergeTranscriptAfterError(server, null, error).map((entry) => entry.id)).toEqual(["u", "a1", "t1", "stream-error-1"]);
  });

  it("keeps streamed text the server does not have, and does not repeat text it does", () => {
    const server = [message("u", "user", "check disk"), message("a1", "assistant", "Checking."), message("a2", "assistant", "Disk is fine.")];
    const lost = message("stream-partial-1", "assistant", "Half an answer that was never sa");
    expect(mergeTranscriptAfterError(server, lost, error).map((entry) => entry.id)).toEqual(["u", "a1", "a2", "stream-partial-1", "stream-error-1"]);
    const saved = message("stream-partial-2", "assistant", "Checking.\n\nDisk is fine.");
    expect(mergeTranscriptAfterError(server, saved, error).map((entry) => entry.id)).toEqual(["u", "a1", "a2", "stream-error-1"]);
    // Text of an earlier turn does not count as this turn's.
    const earlier = [message("a0", "assistant", "Old answer"), message("u", "user", "again")];
    expect(mergeTranscriptAfterError(earlier, message("p", "assistant", "Old answer"), error).map((entry) => entry.id)).toEqual(["a0", "u", "p", "stream-error-1"]);
  });
});

/* ── Polish ─────────────────────────────────────────────────────────── */

describe("polish", () => {
  it("summarizes an executed command for history: what ran, how it ended, what it printed last", () => {
    const summary = summarizeActionResult({
      actionType: "execute_command", params: JSON.stringify({ serverId: "srv-1", command: "systemctl restart nginx" }),
      result: JSON.stringify({ commandRequestId: "cmd-1", command: "systemctl restart nginx", exitCode: 1, stdout: "", stderr: "Job for nginx.service failed.", targets: [{ serverId: "srv-1" }] }),
    });
    expect(summary).toEqual({ command: "systemctl restart nginx", exitCode: 1, output: "Job for nginx.service failed." });
    // Several targets, a withheld output, a config change (the path stands for the command), a list.
    expect(summarizeActionResult({ actionType: "execute_command", params: "{}", result: JSON.stringify({ command: "uptime", exitCode: 0, stdout: null, redacted: true, targets: [{}, {}, {}] }) }))
      .toEqual({ command: "uptime", exitCode: 0, targets: 3, redacted: true });
    expect(summarizeActionResult({ actionType: "modify_config", params: JSON.stringify({ configPath: "/etc/nginx/nginx.conf" }), result: JSON.stringify({ command: null, exitCode: 0, stdout: "" }) }))
      .toMatchObject({ command: "/etc/nginx/nginx.conf", exitCode: 0 });
    expect(summarizeActionResult({ actionType: "list_servers", params: "{}", result: JSON.stringify({ servers: [{ id: "a" }, { id: "b" }] }) })).toEqual({ count: 2 });
    expect(summarizeActionResult({ actionType: "execute_command", params: "{}", result: null })).toBeNull();
    expect(summarizeActionResult({ actionType: "execute_command", params: "{}", result: "not json" })).toBeNull();
    expect(summarizeToolData({ content: "a page", exitCode: 0 })).toMatchObject({ output: "a page", exitCode: 0 });
  });

  it("caps the pending-approvals bar so cards never bury the transcript", () => {
    const list = readFileSync(path.resolve(process.cwd(), "src/app/ai/ai-message-list.tsx"), "utf8");
    // A tray under the transcript (not over it), at most 45% of the chat column, scrolling inside itself.
    expect(list).toMatch(/data-pending-approvals=""[\s\S]{0,120}className="flex max-h-\[45%\] min-h-0 shrink-0 flex-col/);
    expect(list).toMatch(/className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain/);
  });

  it("offers Fetch models while editing a provider and writes no stray separator for a default endpoint", () => {
    const panel = readFileSync(path.resolve(process.cwd(), "src/app/ai/ai-provider-panel.tsx"), "utf8");
    expect(panel).toMatch(/onClick=\{\(\) => void fetchEditModels\(\)\}/);
    expect(panel).toMatch(/\[p\.baseUrl, p\.defaultModel\]\.filter\(\(part\) => Boolean\(part\?\.trim\(\)\)\)\.join\(" · "\)/);
    expect(panel).not.toMatch(/\{p\.baseUrl\} · \{p\.defaultModel\}/);
  });
});
