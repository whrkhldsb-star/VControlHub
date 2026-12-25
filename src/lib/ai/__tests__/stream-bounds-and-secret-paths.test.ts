import { describe, expect, it, vi } from "vitest";

import { consumeProviderChatStream } from "@/lib/ai/chat-stream";
import { isSensitiveRemotePath } from "@/lib/command/sensitive-paths";

vi.mock("@/lib/ssh/client", () => ({
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => {}),
}));

describe("R13 deep remediation regressions", () => {
  it("bounds streamed AI provider content and reasoning in memory", async () => {
    const chunkText = "A".repeat(100_000);
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: chunkText, reasoning_content: chunkText } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: chunkText, reasoning_content: chunkText } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: chunkText, reasoning_content: chunkText } }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        controller.close();
      },
    });
    const state = await consumeProviderChatStream({
      body,
      providerType: "OPENAI",
      onEvent: () => {},
    });
    expect(state.content.length).toBe(200_000);
    expect(state.reasoning.length).toBe(200_000);
  });

  it("blocks sensitive secret paths in AI hosted read-only file commands", () => {
    expect(isSensitiveRemotePath("/srv/app/.env")).toBe(true);
    expect(isSensitiveRemotePath("/srv/app/prod.env")).toBe(true);
    expect(isSensitiveRemotePath("/etc/rancher/k3s/k3s.yaml")).toBe(true);
    expect(isSensitiveRemotePath("/run/secrets/db_password")).toBe(true);
    expect(isSensitiveRemotePath("/opt/infra/terraform.tfstate")).toBe(true);
    expect(isSensitiveRemotePath("/var/log/nginx/access.log")).toBe(false);
  });
});
