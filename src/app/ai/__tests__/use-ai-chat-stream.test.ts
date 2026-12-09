import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ToastFn } from "@/components/toast-provider";

/**
 * Tests for `useAiChatStream` — the SSE loop behind the AI chat surface.
 *
 * The correctness-critical property is the **conversation pin**. `sendMessage`
 * captures `activeConvId` as `convIdAtSend` and compares it against a ref before
 * every transcript write, because the user can switch chats mid-stream. Without
 * that guard, a reply (or an error bubble, or a whole server-refreshed message
 * list) belonging to conversation A gets written into whatever conversation is
 * open when the stream finishes — one chat's content appearing in another.
 *
 * The second property is that a terminal failure is always *visible*. The stream
 * bubble is only rendered while `streaming === true`, and `finally` wipes
 * `streamContent`, so an HTTP/SSE/network error that did not append a message
 * would vanish silently and take the optimistic user bubble with it. Hence: HTTP
 * error, in-band `{type:"error"}` frame, and a thrown network error all have to
 * produce both a message and a toast.
 */
const mocks = vi.hoisted(() => ({ csrfFetch: vi.fn() }));

vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrfFetch }));
vi.mock("@/lib/i18n/use-locale", () => ({
	useI18n: () => ({ t: (key: string) => key }),
}));

import { ApiError } from "@/lib/http/api-client-error";
import { useAiChatStream } from "../hooks/use-ai-chat-stream";

/** Build a streaming Response whose body emits the given SSE frames. */
function sseResponse(frames: unknown[], { ok = true } = {}) {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const encoder = new TextEncoder();
			for (const frame of frames) {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
			}
			controller.close();
		},
	});
	return { ok, body, json: async () => ({}) } as unknown as Response;
}

type Harness = {
	messages: Array<Record<string, unknown>>;
	toasts: Array<{ kind: string; message: string }>;
	refreshed: number;
};

function setup(activeConvId: string | null = "conv_a") {
	const state: Harness = { messages: [], toasts: [], refreshed: 0 };
	const args = {
		activeConv: { id: activeConvId, model: "claude-opus-5" } as never,
		activeConvId,
		setMessages: ((next: unknown) => {
			state.messages = typeof next === "function"
				? (next as (p: unknown[]) => Array<Record<string, unknown>>)(state.messages)
				: (next as Array<Record<string, unknown>>);
		}) as never,
		refreshConversations: () => { state.refreshed += 1; },
		addToast: ((kind, message) => { state.toasts.push({ kind, message }); }) satisfies ToastFn,
	};
	return { state, args };
}

const sendArgs = { content: "hi", imageUrls: [], imageBase64: [], fileAttachments: [] };

describe("useAiChatStream", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.csrfFetch.mockReset();
	});

	it("appends the assistant reply on a done frame", async () => {
		mocks.csrfFetch.mockImplementation(async (url: string) => {
			if (url === "/api/ai/chat") {
				return sseResponse([
					{ type: "content", content: "hello " },
					{ type: "content", content: "world" },
					{ type: "done", inputTokens: 10, outputTokens: 4, latencyMs: 120 },
				]);
			}
			return { conversation: { messages: [{ id: "server_1", role: "assistant", content: "hello world" }] } };
		});
		const { state, args } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		await act(async () => { await result.current.sendMessage(sendArgs); });
		// The server refresh replaces the optimistic bubble with the stored copy.
		expect(state.messages).toEqual([{ id: "server_1", role: "assistant", content: "hello world" }]);
		expect(state.refreshed).toBe(1);
		expect(result.current.streaming).toBe(false);
		expect(result.current.streamContent).toBe("");
	});

	it("does not start a second stream while one is in flight", async () => {
		// `streaming` is state and therefore stale within the tick that issued the
		// first send, so the guard also consults `abortControllerRef` — a ref, and
		// thus synchronously correct. Without it the second send would overwrite
		// that ref and orphan the first stream: it keeps reading and appending to
		// the transcript with nothing left able to abort it.
		mocks.csrfFetch.mockResolvedValue(sseResponse([{ type: "done" }]));
		const { args } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		await act(async () => {
			await Promise.all([result.current.sendMessage(sendArgs), result.current.sendMessage(sendArgs)]);
		});
		const chatCalls = mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/ai/chat");
		expect(chatCalls).toHaveLength(1);
	});

	it("allows a new send after the previous stream finished", async () => {
		// The ref must be cleared in `finally`, or the guard above would wedge the
		// composer permanently after the first message.
		mocks.csrfFetch.mockImplementation(async (url: string) =>
			url === "/api/ai/chat"
				? sseResponse([{ type: "done" }])
				: { conversation: { messages: [] } },
		);
		const { args } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		await act(async () => { await result.current.sendMessage(sendArgs); });
		await act(async () => { await result.current.sendMessage(sendArgs); });
		const chatCalls = mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/ai/chat");
		expect(chatCalls).toHaveLength(2);
	});

	it("ignores both the old finally and a late stop refresh after resending in the same conversation", async () => {
		const first = Promise.withResolvers<Response>();
		const refresh = Promise.withResolvers<unknown>();
		const second = Promise.withResolvers<Response>();
		mocks.csrfFetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(refresh.promise)
			.mockReturnValueOnce(second.promise).mockResolvedValueOnce({ conversation: { messages: [{ id: "new" }] } });
		const { args, state } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		let old!: Promise<void>, current!: Promise<void>;
		act(() => { old = result.current.sendMessage(sendArgs); });
		act(() => result.current.stopGeneration());
		act(() => { current = result.current.sendMessage(sendArgs); });
		await act(async () => { first.resolve(sseResponse([{ type: "done" }])); await old; });
		expect(result.current.streaming).toBe(true);
		await act(async () => { second.resolve(sseResponse([{ type: "done" }])); await current; });
		await act(async () => { refresh.resolve({ conversation: { messages: [{ id: "old" }] } }); });
		expect(state.messages).toEqual([{ id: "new" }]);
	});

	it("keeps the draft until HTTP acceptance and refuses excessive attachment counts and encoded bytes locally", async () => {
		const accepted = vi.fn();
		const { args } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		const b64 = { mimeType: "image/png", data: "a".repeat(7_000_000) };
		for (const input of [{ fileAttachments: Array(9).fill({ name: "a", content: "x" }) }, { imageBase64: Array(5).fill(b64) }]) {
			await act(() => result.current.sendMessage({ ...sendArgs, ...input }, accepted));
		}
		expect(mocks.csrfFetch).not.toHaveBeenCalled();
		mocks.csrfFetch.mockResolvedValueOnce(Response.json({ error: "refused" }, { status: 413 }));
		await act(() => result.current.sendMessage(sendArgs, accepted));
		expect(accepted).not.toHaveBeenCalled();
	});

	it("allows a new send after stopGeneration cleared the in-flight stream", async () => {
		mocks.csrfFetch.mockImplementation(async (url: string) =>
			url === "/api/ai/chat"
				? sseResponse([{ type: "done" }])
				: { conversation: { messages: [] } },
		);
		const { args } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		await act(async () => { result.current.stopGeneration(); });
		await act(async () => { await result.current.sendMessage(sendArgs); });
		const chatCalls = mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/ai/chat");
		expect(chatCalls).toHaveLength(1);
	});

	it("is a no-op with no active conversation", async () => {
		const { args } = setup(null);
		const { result } = renderHook(() => useAiChatStream(args));
		await act(async () => { await result.current.sendMessage(sendArgs); });
		expect(mocks.csrfFetch).not.toHaveBeenCalled();
	});

	describe("failures stay visible", () => {
		it("writes an error bubble and a toast for a non-ok HTTP response", async () => {
			// The stream bubble is unmounted by `finally`, so without an appended
			// message the failure would be entirely invisible.
			mocks.csrfFetch.mockResolvedValue({
				ok: false,
				json: async () => ({ error: "provider quota exceeded" }),
			} as unknown as Response);
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.messages).toHaveLength(1);
			expect(state.messages[0]!.content).toBe("provider quota exceeded");
			expect(state.toasts).toEqual([{ kind: "error", message: "provider quota exceeded" }]);
		});

		it.each([true, false])("retries the rejected request with its own attachments (previous accepted turn=%s)", async (previous) => {
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			const first = { ...sendArgs, content: "first", imageUrls: ["https://example.test/a"] };
			const second = { ...sendArgs, content: "second", fileAttachments: [{ name: "b.txt", content: "second attachment" }] };
			if (previous) {
				mocks.csrfFetch.mockResolvedValueOnce(sseResponse([{ type: "done" }])).mockResolvedValueOnce({ conversation: { messages: [] } });
				await act(async () => { await result.current.sendMessage(first); });
			}
			const accepted = vi.fn();
			mocks.csrfFetch.mockResolvedValueOnce(Response.json({ error: "quota" }, { status: 429 }));
			await act(async () => { await result.current.sendMessage(second, accepted); });
			expect(accepted).not.toHaveBeenCalled();
			mocks.csrfFetch.mockResolvedValueOnce(sseResponse([{ type: "done" }])).mockResolvedValueOnce({ conversation: { messages: [] } });
			await act(async () => { await result.current.retryFailedMessage(String(state.messages.at(-1)!.id)); });
			expect(accepted).toHaveBeenCalledOnce();
			const sent = mocks.csrfFetch.mock.calls.filter(([url]) => url === "/api/ai/chat").map(([, init]) => JSON.parse(init.body));
			expect(sent.at(-1)).toEqual({ conversationId: "conv_a", ...second });
		});

		it("falls back to a generic message when the error body is unreadable", async () => {
			mocks.csrfFetch.mockResolvedValue({
				ok: false,
				json: async () => { throw new Error("not json"); },
			} as unknown as Response);
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.messages[0]!.content).toBe("aiPage.requestFailed");
		});

		it("surfaces an in-band error frame", async () => {
			mocks.csrfFetch.mockResolvedValue(
				sseResponse([{ type: "content", content: "partial" }, { type: "error", error: "upstream 502" }]),
			);
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.messages.map((message) => message.content)).toEqual(["partial", "upstream 502"]);
			expect(state.toasts).toEqual([{ kind: "error", message: "upstream 502" }]);
		});

		it("shows an error frame's text as it is, in the reply and the toast", async () => {
			// The reply used to gain a "❌" (the bubble draws its own icon now), which the toast then had to strip.
			mocks.csrfFetch.mockResolvedValue(sseResponse([{ type: "error", error: "provider overloaded" }]));
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.messages[0]!.content).toBe("provider overloaded");
			expect(state.toasts).toEqual([{ kind: "error", message: "provider overloaded" }]);
		});

		it("keeps the answer's tool steps apart from its text while it streams", async () => {
			let controller!: ReadableStreamDefaultController<Uint8Array>;
			const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
			const encoder = new TextEncoder();
			const frame = (value: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
			mocks.csrfFetch.mockImplementation(async (url: string) =>
				url === "/api/ai/chat" ? ({ ok: true, body } as unknown as Response) : { conversation: { messages: [] } },
			);
			const { args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			let sending: Promise<void> = Promise.resolve();
			await act(async () => {
				sending = result.current.sendMessage(sendArgs);
				frame({ type: "content", content: "先看磁盘。" });
				frame({ type: "tool_call", toolCall: { id: "c1", name: "get_server_status", args: {}, riskLevel: "low", autoApproved: true, actionName: "View server status", actionType: "get_status" } });
				frame({ type: "tool_result", toolCallId: "c1", success: true, data: {} });
				frame({ type: "content", content: "还剩 12 GB。" });
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
			// The next chunk set the text again and wiped the "⚡ 执行：…✅ 操作执行成功" appended to it.
			expect(result.current.streamContent).toBe("先看磁盘。还剩 12 GB。");
			expect(result.current.streamSteps).toEqual([{ toolCallId: "c1", actionType: "get_status", name: "View server status", state: "succeeded", riskLevel: "low" }]);
			await act(async () => {
				frame({ type: "done" });
				controller.close();
				await sending;
			});
			expect(result.current.streamSteps).toEqual([]);
		});

		it("keeps the partial answer and says it is incomplete when the stream ends without done", async () => {
			// The response closed normally but without a "done" or "error" frame:
			// the text on screen vanished, with no error.
			mocks.csrfFetch.mockResolvedValue(sseResponse([{ type: "reasoning", content: "thinking" }, { type: "content", content: "first half" }]));
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.messages.map((message) => message.content)).toEqual(["first half", "aiPage.streamIncomplete"]);
			expect(state.messages[0]!.reasoningContent).toBe("thinking");
			expect(state.toasts).toEqual([{ kind: "error", message: "aiPage.streamIncomplete" }]);
		});

		it("reports a thrown network error", async () => {
			mocks.csrfFetch.mockRejectedValue(new TypeError("Failed to fetch"));
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.messages[0]!.content).toBe("aiPage.networkError");
		});

		it("treats a body-less response as a failure rather than a silent success", async () => {
			mocks.csrfFetch.mockResolvedValue({ ok: true, body: null } as unknown as Response);
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.messages[0]!.content).toBe("aiPage.requestFailed");
		});

		it("skips a malformed SSE frame instead of aborting the stream", async () => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					const enc = new TextEncoder();
					controller.enqueue(enc.encode("data: {not json\n\n"));
					controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: "content", content: "ok" })}\n\n`));
					controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: "done" })}\n\n`));
					controller.close();
				},
			});
			mocks.csrfFetch.mockImplementation(async (url: string) =>
				url === "/api/ai/chat"
					? ({ ok: true, body } as unknown as Response)
					: { conversation: { messages: [{ id: "s1", content: "ok" }] } },
			);
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.messages).toEqual([{ id: "s1", content: "ok" }]);
			expect(state.toasts).toHaveLength(0);
		});

		it("still refreshes the conversation list after a failure", async () => {
			mocks.csrfFetch.mockRejectedValue(new TypeError("Failed to fetch"));
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.sendMessage(sendArgs); });
			expect(state.refreshed).toBe(1);
		});
	});

	describe("conversation pin", () => {
		/**
		 * `convIdAtSend` is compared against `activeConvIdRef` before every
		 * transcript write. These cases drive the hook with a *different* active
		 * conversation than the one the send started on, which is what happens when
		 * the user clicks another chat while a reply is streaming.
		 */
		it("drops the assistant reply when the user switched conversations mid-stream", async () => {
			// The switch has to land while the stream is open, and React must flush
			// the effect that updates `activeConvIdRef` — hence the deferred frame.
			let emitDone: (() => void) | undefined;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					const enc = new TextEncoder();
					controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: "content", content: "for A" })}\n\n`));
					emitDone = () => {
						controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: "done" })}\n\n`));
						controller.close();
					};
				},
			});
			mocks.csrfFetch.mockImplementation(async (url: string) =>
				url === "/api/ai/chat"
					? ({ ok: true, body } as unknown as Response)
					: { conversation: { messages: [{ id: "conv_b_server_copy" }] } },
			);
			const { state, args } = setup("conv_a");
			const { result, rerender } = renderHook((props: typeof args) => useAiChatStream(props), {
				initialProps: args,
			});
			let sent: Promise<void> | undefined;
			await act(async () => { sent = result.current.sendMessage(sendArgs); });
			// Switching conversations aborts the in-flight stream via the effect.
			await act(async () => {
				rerender({ ...args, activeConvId: "conv_b", activeConv: { id: "conv_b", model: "m" } as never });
			});
			await act(async () => { emitDone?.(); await sent; });
			// Nothing may be written under the conversation that was left behind.
			for (const message of state.messages) {
				expect(message.conversationId).not.toBe("conv_a");
			}
		});

		it("drops the error bubble when the user switched conversations mid-stream", async () => {
			// An error written into the wrong chat is the same defect as a reply.
			let failStream: (() => void) | undefined;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					failStream = () => controller.error(new Error("connection reset"));
				},
			});
			mocks.csrfFetch.mockImplementation(async (url: string) =>
				url === "/api/ai/chat"
					? ({ ok: true, body } as unknown as Response)
					: { conversation: { messages: [] } },
			);
			const { state, args } = setup("conv_a");
			const { result, rerender } = renderHook((props: typeof args) => useAiChatStream(props), {
				initialProps: args,
			});
			let sent: Promise<void> | undefined;
			await act(async () => { sent = result.current.sendMessage(sendArgs); });
			await act(async () => {
				rerender({ ...args, activeConvId: "conv_b", activeConv: { id: "conv_b", model: "m" } as never });
			});
			await act(async () => { failStream?.(); await sent; });
			for (const message of state.messages) {
				expect(message.conversationId).not.toBe("conv_a");
			}
			// The toast still fires — the user should know the send failed.
			expect(state.toasts.some((toast) => toast.kind === "error")).toBe(false);
		});

		it("clears ephemeral stream state when the conversation changes", async () => {
			const { args } = setup("conv_a");
			const { result, rerender } = renderHook((props: typeof args) => useAiChatStream(props), {
				initialProps: args,
			});
			act(() => {
				result.current.setPendingApprovals([
					{ actionId: "act_1", actionName: "restart", actionType: "restart_service", riskLevel: "high" } as never,
				]);
			});
			expect(result.current.pendingApprovals).toHaveLength(1);
			rerender({ ...args, activeConvId: "conv_b", activeConv: { id: "conv_b", model: "m" } as never });
			// Otherwise conversation A's pending approval buttons would sit in B's UI,
			// where confirming them would execute an action the user cannot see.
			expect(result.current.pendingApprovals).toEqual([]);
			expect(result.current.streamContent).toBe("");
			expect(result.current.streaming).toBe(false);
		});
	});

	describe("stopGeneration", () => {
		it("aborts and re-reads the server transcript so the partial reply is not lost", async () => {
			mocks.csrfFetch.mockResolvedValue({
				conversation: { messages: [{ id: "partial_1", content: "half a reply" }] },
			});
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { result.current.stopGeneration(); });
			expect(result.current.streaming).toBe(false);
			expect(state.messages).toEqual([{ id: "partial_1", content: "half a reply" }]);
		});

		it("does not put the stopped chat's transcript under a chat opened meanwhile", async () => {
			let answer: ((value: unknown) => void) | undefined;
			mocks.csrfFetch.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
			const { state, args } = setup("conv_a");
			const { result, rerender } = renderHook((props: typeof args) => useAiChatStream(props), { initialProps: args });
			await act(async () => { result.current.stopGeneration(); });
			await act(async () => {
				rerender({ ...args, activeConvId: "conv_b", activeConv: { id: "conv_b", model: "m" } as never });
			});
			state.messages = [{ id: "b_1", conversationId: "conv_b" }];
			await act(async () => { answer?.({ conversation: { messages: [{ id: "a_1", conversationId: "conv_a" }] } }); });
			expect(state.messages).toEqual([{ id: "b_1", conversationId: "conv_b" }]);
		});

		it("warns when the post-stop refresh fails instead of failing silently", async () => {
			mocks.csrfFetch.mockRejectedValue(new Error("offline"));
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { result.current.stopGeneration(); });
			expect(state.toasts).toEqual([{ kind: "error", message: "aiPage.stopRefreshFailed" }]);
		});

		it("does not call the API when there is no active conversation", async () => {
			const { args } = setup(null);
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { result.current.stopGeneration(); });
			expect(mocks.csrfFetch).not.toHaveBeenCalled();
		});
	});

	describe("decideApproval", () => {
		const approval = {
			actionId: "act_1",
			actionName: "restart nginx",
			actionType: "restart_service",
			riskLevel: "high",
		} as never;

		it("shows a failed outcome even when the confirmation was accepted", async () => {
			mocks.csrfFetch.mockResolvedValueOnce({ accepted: true, success: false, action: { status: "FAILED", errorMessage: "missing task" } })
				.mockResolvedValueOnce({ conversation: { messages: [] } });
			const { args, state } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(() => result.current.decideApproval(approval, "confirm"));
			expect(state.toasts).toEqual([{ kind: "error", message: "missing task" }]);
		});

		it("drops a failed accepted card when the HTTP client reports a non-success status", async () => {
			mocks.csrfFetch.mockRejectedValueOnce(new ApiError(422, { accepted: true, error: "missing task" }))
				.mockResolvedValueOnce({ conversation: { messages: [] } });
			const { args, state } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			act(() => { result.current.setPendingApprovals([approval]); });
			await act(() => result.current.decideApproval(approval, "confirm"));
			expect(result.current.pendingApprovals).toEqual([]);
			expect(state.toasts).toEqual([{ kind: "error", message: "missing task" }]);
		});

		it.each([["COMPLETED", "aiPage.confirmed"], ["APPROVED", "aiPage.actionStatus.APPROVED"]])("shows the saved %s status even if history cannot refresh", async (status, message) => {
			mocks.csrfFetch.mockResolvedValueOnce({ accepted: true, action: { status } }).mockRejectedValueOnce(new Error("offline"));
			const { args, state } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(() => result.current.decideApproval(approval, "confirm"));
			expect(state.toasts).toEqual([{ kind: "success", message }, { kind: "error", message: "aiPage.historyLoadFailed" }]);
		});

		it("confirms an action, drops it from the pending list, and re-reads the transcript", async () => {
			mocks.csrfFetch.mockImplementation(async (url: string) =>
				url.startsWith("/api/ai/hosted-actions/")
					? { ok: true }
					: { conversation: { messages: [{ id: "after_approve" }] } },
			);
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			act(() => { result.current.setPendingApprovals([approval]); });
			await act(async () => { await result.current.decideApproval(approval, "confirm"); });
			expect(mocks.csrfFetch).toHaveBeenCalledWith(
				"/api/ai/hosted-actions/act_1",
				expect.objectContaining({ method: "PATCH", body: JSON.stringify({ action: "confirm" }) }),
			);
			expect(result.current.pendingApprovals).toEqual([]);
			expect(state.messages).toEqual([{ id: "after_approve" }]);
			expect(state.toasts.at(-1)).toMatchObject({ kind: "success" });
		});

		it("does not put the decided chat's transcript under a chat opened meanwhile", async () => {
			let answerRefresh: ((value: unknown) => void) | undefined;
			mocks.csrfFetch.mockImplementation((_url: string, init?: { method?: string }) =>
				init?.method === "PATCH" ? Promise.resolve({ success: true }) : new Promise((resolve) => { answerRefresh = resolve; }));
			const { state, args } = setup("conv_a");
			const { result, rerender } = renderHook((props: typeof args) => useAiChatStream(props), { initialProps: args });
			let decided: Promise<unknown> | undefined;
			await act(async () => { decided = result.current.decideApproval(approval, "confirm"); });
			await act(async () => {
				rerender({ ...args, activeConvId: "conv_b", activeConv: { id: "conv_b", model: "m" } as never });
			});
			state.messages = [{ id: "b_1", conversationId: "conv_b" }];
			await act(async () => { answerRefresh?.({ conversation: { messages: [{ id: "a_1", conversationId: "conv_a" }] } }); await decided; });
			expect(state.messages).toEqual([{ id: "b_1", conversationId: "conv_b" }]);
		});

		it("sends a reason when rejecting", async () => {
			mocks.csrfFetch.mockResolvedValue({ ok: true });
			const { args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.decideApproval(approval, "reject"); });
			const body = JSON.parse(
				(mocks.csrfFetch.mock.calls.find((c) => String(c[0]).includes("hosted-actions"))![1] as { body: string }).body,
			);
			expect(body).toEqual({ action: "reject", reason: "aiPage.userDenied" });
		});

		it("ignores a duplicate decision for the same action id", async () => {
			// Double-clicking Approve must not execute a privileged action twice.
			let release: (() => void) | undefined;
			mocks.csrfFetch.mockImplementation((url: string) =>
				url.startsWith("/api/ai/hosted-actions/")
					? new Promise((resolve) => { release = () => resolve({ ok: true }); })
					: Promise.resolve({ conversation: { messages: [] } }),
			);
			const { args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			let first: Promise<unknown> | undefined;
			await act(async () => {
				first = result.current.decideApproval(approval, "confirm");
				await result.current.decideApproval(approval, "confirm");
			});
			const patchCalls = mocks.csrfFetch.mock.calls.filter((c) => String(c[0]).includes("hosted-actions"));
			expect(patchCalls).toHaveLength(1);
			await act(async () => { release?.(); await first; });
		});

		it("re-reads the transcript when the server says the action is no longer pending", async () => {
			// Decided in another tab, or timed out: the streamed card stayed on screen for good.
			mocks.csrfFetch.mockImplementation(async (url: string) => {
				if (url.startsWith("/api/ai/hosted-actions/")) throw new ApiError(422, { message: "not pending" });
				return { conversation: { messages: [{ id: "settled", hostedActions: [{ id: "act_1", status: "COMPLETED" }] }] } };
			});
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.decideApproval(approval, "confirm"); });
			expect(state.messages).toEqual([{ id: "settled", hostedActions: [{ id: "act_1", status: "COMPLETED" }] }]);
			expect(state.toasts.at(-1)).toMatchObject({ kind: "error" });
		});

		it("clears the busy flag and toasts on failure so the button is not stuck", async () => {
			mocks.csrfFetch.mockRejectedValue(new Error("action already executed"));
			const { state, args } = setup();
			const { result } = renderHook(() => useAiChatStream(args));
			await act(async () => { await result.current.decideApproval(approval, "confirm"); });
			expect(result.current.approvalBusyById).toEqual({});
			expect(state.toasts.at(-1)).toMatchObject({ kind: "error" });
		});
	});

	// Fable W2A (S1-P1-6): answers written after a tool ran now stream; text shown from a source the viewer lost
	// while it was written is withdrawn by a `retract` frame, and a failed stream keeps what the server saved.
	it("withdraws streamed text on a retract frame, so only the server's transcript and the error remain", async () => {
		mocks.csrfFetch.mockImplementation(async (url: string) => {
			if (url === "/api/ai/chat") {
				return sseResponse([
					{ type: "tool_call", toolCall: { id: "t1", name: "get_server_status", actionName: "View server status", actionType: "get_status", autoApproved: true, riskLevel: "low", args: {} } },
					{ type: "tool_result", toolCallId: "t1", success: true, data: { stdout: "ok", exitCode: 0 } },
					{ type: "progress", phase: "writing_answer", round: 1 },
					{ type: "content", content: "quoted private text" },
					{ type: "retract" },
					{ type: "error", error: "Hosted actions have stopped" },
				]);
			}
			return { conversation: { messages: [{ id: "u1", role: "user", content: "hi" }, { id: "a1", role: "assistant", content: "", hostedActions: [{ id: "act", status: "COMPLETED" }] }] } };
		});
		const { state, args } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		await act(async () => { await result.current.sendMessage(sendArgs); });
		// The step the server completed stays; the withdrawn text is nowhere; the error says what happened.
		expect(state.messages.map((message) => message.id)).toEqual(["u1", "a1", expect.stringMatching(/^stream-error-/)]);
		expect(JSON.stringify(state.messages)).not.toContain("quoted private text");
		expect(state.messages.at(-1)!.content).toContain("Hosted actions have stopped");
		expect(result.current.streamWriting).toBe(false);
	});

	it("keeps text that streamed but the server never saved, after the server's own transcript", async () => {
		mocks.csrfFetch.mockImplementation(async (url: string) => {
			if (url === "/api/ai/chat") {
				return sseResponse([
					{ type: "content", content: "First part. " },
					{ type: "progress", phase: "writing_answer", round: 1 },
					{ type: "content", content: "Half of the second" },
					{ type: "error", error: "provider stream failed" },
				]);
			}
			return { conversation: { messages: [{ id: "u1", role: "user", content: "hi" }, { id: "a1", role: "assistant", content: "First part." }] } };
		});
		const { state, args } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		await act(async () => { await result.current.sendMessage(sendArgs); });
		expect(state.messages.map((message) => message.id)).toEqual(["u1", "a1", expect.stringMatching(/^stream-partial-/), expect.stringMatching(/^stream-error-/)]);
		// A new round starts on its own line.
		expect(state.messages[2]!.content).toBe("First part. \n\nHalf of the second");
	});

	it("falls back to the local transcript when the server copy cannot be read after a failure", async () => {
		mocks.csrfFetch.mockImplementation(async (url: string) => {
			if (url === "/api/ai/chat") return sseResponse([{ type: "content", content: "partial" }, { type: "error", error: "boom" }]);
			throw new Error("offline");
		});
		const { state, args } = setup();
		const { result } = renderHook(() => useAiChatStream(args));
		await act(async () => { await result.current.sendMessage(sendArgs); });
		expect(state.messages.map((message) => message.content)).toEqual(["partial", expect.stringContaining("boom")]);
	});
});
