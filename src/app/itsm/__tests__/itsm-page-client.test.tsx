import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ItsmPageClient } from "../itsm-page-client";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { I18nProvider } from "@/lib/i18n/provider";
import type { ItsmConnectionRecord, ItsmEventRecord } from "@/lib/itsm/types";

vi.mock("@/lib/auth/csrf-client", () => ({
	csrfFetch: vi.fn(),
}));
// The form's unsaved-changes guard navigates with the router.
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/itsm",
	useSearchParams: () => new URLSearchParams(),
}));

const toastSpy = vi.fn();
vi.mock("@/components/toast-provider", () => ({
	useToast: () => ({ addToast: toastSpy }),
}));

function wrap(ui: React.ReactElement) {
	return <I18nProvider initialLocale="zh">{ui}</I18nProvider>;
}

const connection: ItsmConnectionRecord = {
	id: "conn-1",
	name: "值班 Slack",
	provider: "slack",
	direction: "bidirectional",
	enabled: true,
	config: { webhookUrl: "https://hooks.example.com/x" },
	hasCredentials: true,
	teamId: "team-1",
	lastOutboundAt: null,
	lastInboundAt: null,
	lastError: null,
	createdById: "user-1",
	createdAt: "2026-07-01T00:00:00.000Z",
	updatedAt: "2026-07-01T00:00:00.000Z",
};

const emptyEvents: ItsmEventRecord[] = [];
const header = { title: "ITSM / IM 双向集成" };

/** The form opens from the header; with no connection yet the empty list offers it too. */
async function openForm(user: ReturnType<typeof userEvent.setup>) {
	await user.click(screen.getAllByRole("button", { name: "新建连接" })[0]!);
}

describe("ItsmPageClient destructive UX", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		toastSpy.mockReset();
		vi.mocked(csrfFetch).mockReset();
	});

	it("surfaces reload failures via toast instead of silent catch", async () => {
		const user = userEvent.setup();
		vi.mocked(csrfFetch).mockRejectedValue(new Error("网络不可用"));

		render(
			wrap(
				<ItsmPageClient
					header={header}
					initialConnections={[connection]}
					initialEvents={emptyEvents}
					canManage
					publicBaseUrl="https://example.test"
				/>,
			),
		);

		await user.click(screen.getByRole("button", { name: "刷新" }));

		await waitFor(() => {
			expect(toastSpy).toHaveBeenCalledWith("error", "网络不可用");
		});
	});

	it("keeps a next connection typed while the previous one was saving", async () => {
		const user = userEvent.setup();
		let finish: (value: unknown) => void = () => undefined;
		vi.mocked(csrfFetch).mockImplementation(((_url: string, init?: { method?: string }) =>
			init?.method === "POST" ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ connections: [], events: [] })) as never);
		render(wrap(<ItsmPageClient header={header} initialConnections={[]} initialEvents={emptyEvents} canManage publicBaseUrl="https://example.test" />));
		await openForm(user);

		const name = screen.getByPlaceholderText("例如：值班 Slack");
		await user.type(name, "A");
		await user.click(screen.getByRole("button", { name: "创建连接" }));
		await user.clear(name);
		await user.type(name, "B");
		finish({ id: "conn-a" });

		await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("success", expect.any(String)));
		expect(name).toHaveValue("B");
		// A next connection is being written: the form stays open.
		expect(screen.getByRole("heading", { name: "新建连接" })).toBeInTheDocument();
	});

	it("sends only the fields of the chosen channel", async () => {
		// A field hidden by a change of channel kept what had been typed into it and was sent along: a Telegram
		// connection was saved (and listed) with the webhook address typed for Slack a moment earlier, and a Slack
		// connection stored a bot token it has no use for.
		const user = userEvent.setup();
		vi.mocked(csrfFetch).mockResolvedValue({ connections: [], events: [] } as never);
		render(wrap(<ItsmPageClient header={header} initialConnections={[]} initialEvents={emptyEvents} canManage publicBaseUrl="https://example.test" />));
		await openForm(user);

		await user.type(screen.getByPlaceholderText("例如：值班 Slack"), "值班群");
		await user.type(screen.getByLabelText("Webhook URL"), "https://hooks.slack.com/services/T/B/x");
		await user.selectOptions(screen.getByLabelText("提供商"), "telegram");
		await user.type(screen.getByLabelText("Bot Token"), "123:abc");
		await user.type(screen.getByLabelText("Chat ID"), "-100123");
		await user.click(screen.getByRole("button", { name: "创建连接" }));

		await waitFor(() => expect(vi.mocked(csrfFetch).mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === "POST")).toBe(true));
		const sent = () => {
			const posts = vi.mocked(csrfFetch).mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === "POST");
			return JSON.parse(String((posts.at(-1)![1] as RequestInit).body)) as { provider: string; credentials: Record<string, string>; config: Record<string, unknown> };
		};
		expect(sent().provider).toBe("telegram");
		expect(sent().config).toEqual({ chatId: "-100123", createOnInbound: true });
		expect(sent().credentials).toEqual({ botToken: "123:abc" });

		// Created, the form closed. And the other way round, in a new one.
		await waitFor(() => expect(screen.queryByRole("heading", { name: "新建连接" })).not.toBeInTheDocument());
		await openForm(user);
		await user.selectOptions(screen.getByLabelText("提供商"), "telegram");
		await user.type(screen.getByPlaceholderText("例如：值班 Slack"), "运维群");
		await user.type(screen.getByLabelText("Bot Token"), "456:def");
		await user.type(screen.getByLabelText("Chat ID"), "-100456");
		await user.selectOptions(screen.getByLabelText("提供商"), "slack");
		await user.type(screen.getByLabelText("Webhook URL"), "https://hooks.slack.com/services/T/B/y");
		await user.click(screen.getByRole("button", { name: "创建连接" }));
		await waitFor(() => expect(sent().provider).toBe("slack"));
		expect(sent().config).toEqual({ webhookUrl: "https://hooks.slack.com/services/T/B/y", createOnInbound: true });
		expect(sent().credentials).toEqual({});
	});

	it("takes the secrets in fields that hide them and that the browser does not remember", async () => {
		const user = userEvent.setup();
		render(wrap(<ItsmPageClient header={header} initialConnections={[]} initialEvents={emptyEvents} canManage publicBaseUrl="https://example.test" />));
		await openForm(user);
		const secret = screen.getByLabelText("入站签名密钥");
		expect(secret).toHaveAttribute("type", "password");
		expect(secret).toHaveAttribute("autocomplete", "new-password");
		await user.selectOptions(screen.getByLabelText("提供商"), "telegram");
		const token = screen.getByLabelText("Bot Token");
		expect(token).toHaveAttribute("type", "password");
		expect(token).toHaveAttribute("autocomplete", "new-password");
	});

	it("requires confirmation before deleting a connection", async () => {
		const user = userEvent.setup();
		vi.mocked(csrfFetch).mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.includes("/api/itsm/connections/conn-1") && init?.method === "DELETE") {
				return { ok: true };
			}
			if (url.includes("/api/itsm/connections") && !url.includes("events")) {
				return { connections: [] };
			}
			if (url.includes("/api/itsm/events")) {
				return { events: [] };
			}
			return {};
		});

		render(
			wrap(
				<ItsmPageClient
					header={header}
					initialConnections={[connection]}
					initialEvents={emptyEvents}
					canManage
					publicBaseUrl="https://example.test"
				/>,
			),
		);

		await user.click(screen.getByRole("button", { name: "删除" }));
		expect(screen.getByRole("dialog")).toBeInTheDocument();
		expect(screen.getByText(/确认删除连接“值班 Slack”/)).toBeInTheDocument();
		expect(csrfFetch).not.toHaveBeenCalledWith(
			"/api/itsm/connections/conn-1",
			expect.objectContaining({ method: "DELETE" }),
		);

		const confirmButtons = screen.getAllByRole("button", { name: "删除" });
		// dialog confirm is the last "删除" after list row button remains mounted
		await user.click(confirmButtons[confirmButtons.length - 1]!);

		await waitFor(() => {
			expect(csrfFetch).toHaveBeenCalledWith(
				"/api/itsm/connections/conn-1",
				expect.objectContaining({ method: "DELETE" }),
			);
		});
		await waitFor(() => {
			expect(toastSpy).toHaveBeenCalledWith("success", "连接已删除");
		});
	});

	it("renders event direction, type, and status as user-facing labels", () => {
		const event: ItsmEventRecord = {
			id: "event-1",
			connectionId: connection.id,
			direction: "outbound",
			eventType: "ticket.created",
			ticketId: "ticket-1",
			status: "ok",
			externalId: null,
			payload: {},
			errorMessage: null,
			createdAt: "2026-07-01T00:00:00.000Z",
		};

		render(wrap(<ItsmPageClient header={header} initialConnections={[connection]} initialEvents={[event]} canManage publicBaseUrl="https://example.test" />));

		expect(screen.getByText("仅出站 · 工单已创建 · 成功")).toBeInTheDocument();
		expect(screen.getByText("关联工单：ticket-1")).toBeInTheDocument();
	});

	it("opens the connection form from the header, not above the list, and closes it on Cancel", async () => {
		const user = userEvent.setup();
		render(wrap(<ItsmPageClient header={header} initialConnections={[connection]} initialEvents={emptyEvents} canManage publicBaseUrl="https://example.test" />));
		expect(screen.queryByPlaceholderText("例如：值班 Slack")).not.toBeInTheDocument();
		// The list says how many connections there are beside its title, as other lists do.
		expect(screen.getByRole("heading", { name: "连接列表" }).parentElement).toHaveTextContent("1");

		await openForm(user);
		expect(screen.getByRole("heading", { name: "新建连接" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "新建连接" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "取消" }));
		expect(screen.queryByPlaceholderText("例如：值班 Slack")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "新建连接" })).toBeInTheDocument();
	});

	it("says a refusal in the form, where the connection was described", async () => {
		const user = userEvent.setup();
		vi.mocked(csrfFetch).mockRejectedValue(new Error("Webhook 地址必须使用 HTTPS"));
		render(wrap(<ItsmPageClient header={header} initialConnections={[]} initialEvents={emptyEvents} canManage publicBaseUrl="https://example.test" />));
		await openForm(user);
		await user.type(screen.getByPlaceholderText("例如：值班 Slack"), "值班群");
		await user.click(screen.getByRole("button", { name: "创建连接" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Webhook 地址必须使用 HTTPS");
		expect(toastSpy).not.toHaveBeenCalledWith("error", expect.anything());
		expect(screen.getByPlaceholderText("例如：值班 Slack")).toHaveValue("值班群");
	});

	it("renders a tickets shortcut and copies the inbound webhook URL", async () => {
		const user = userEvent.setup();
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
		});
		render(
			wrap(
				<ItsmPageClient
					header={header}
					initialConnections={[connection]}
					initialEvents={emptyEvents}
					canManage
					publicBaseUrl="https://example.test"
				/>,
			),
		);
		expect(screen.getByRole("link", { name: "查看工单" })).toHaveAttribute("href", "/tickets");
		await user.click(screen.getByRole("button", { name: "复制地址" }));
		await waitFor(() => {
			expect(writeText).toHaveBeenCalledWith("https://example.test/api/itsm/inbound/conn-1");
		});
		expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
	});
});

describe("ItsmPageClient: stalled deliveries and editing (S4-P1-1, S4-P2-7)", () => {
	const stalled: ItsmEventRecord = {
		id: "event-9", connectionId: connection.id, direction: "outbound", eventType: "ticket.updated", ticketId: "ticket-9",
		status: "unknown", externalId: "ext-9", payload: { predecessor: null }, errorMessage: null, createdAt: "2026-06-01T00:00:00.000Z",
	};
	const blocked: ItsmConnectionRecord = { ...connection, outboundBacklog: { blocked: 1, queued: 3 } };
	const page = (attention: ItsmEventRecord[], events: ItsmEventRecord[] = emptyEvents, connections = [blocked]) =>
		wrap(<ItsmPageClient header={header} initialConnections={connections} initialEvents={events} initialAttention={attention} canManage publicBaseUrl="https://example.test" />);

	beforeEach(() => {
		vi.restoreAllMocks();
		toastSpy.mockReset();
		vi.mocked(csrfFetch).mockReset();
		// After a decision the page reads everything again: the stream has moved on.
		vi.mocked(csrfFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (init?.method === "POST" || init?.method === "PATCH") return { id: "event-9", status: "ok" };
			if (url === "/api/itsm/connections") return { connections: [connection] };
			return { events: [] };
		});
	});

	it("shows the stalled stream on its connection, with what is queued behind it", () => {
		render(page([stalled]));
		expect(screen.getByTestId("itsm-backlog-conn-1")).toHaveTextContent("出站同步受阻：1 个工单，3 个事件排队");
		expect(screen.getByRole("status")).toHaveTextContent("有 1 个出站事件需要人工处理");
		expect(screen.getByRole("link", { name: "ticket-9" })).toHaveAttribute("href", "/tickets/ticket-9");
	});

	it("marks a stalled event as received and reads the page again", async () => {
		const user = userEvent.setup();
		render(page([stalled]));
		await user.click(screen.getByRole("button", { name: "对方已收到" }));

		await waitFor(() => expect(csrfFetch).toHaveBeenCalledWith("/api/itsm/events", expect.objectContaining({
			method: "POST", body: JSON.stringify({ eventId: "event-9", received: true }),
		})));
		await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("success", "已标记为对方已收到，后续事件将继续投递"));
		expect(csrfFetch).toHaveBeenCalledWith("/api/itsm/events?attention=1&limit=100");
		// Settled: neither the notice nor the badge is left.
		await waitFor(() => expect(screen.queryByRole("button", { name: "对方已收到" })).not.toBeInTheDocument());
		expect(screen.queryByTestId("itsm-backlog-conn-1")).not.toBeInTheDocument();
	});

	it("queues a stalled event for delivery again", async () => {
		const user = userEvent.setup();
		render(page([{ ...stalled, status: "error", errorMessage: "HTTP 502" }]));
		await user.click(screen.getByRole("button", { name: "重新发送" }));
		await waitFor(() => expect(csrfFetch).toHaveBeenCalledWith("/api/itsm/events", expect.objectContaining({
			body: JSON.stringify({ eventId: "event-9", received: false }),
		})));
		await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("success", "已重新排队投递"));
	});

	it("says why a decision was refused and shows the event's present state", async () => {
		const user = userEvent.setup();
		render(page([stalled]));
		vi.mocked(csrfFetch).mockRejectedValueOnce(new Error("事件状态已变化"));
		await user.click(screen.getByRole("button", { name: "对方已收到" }));
		await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("error", "事件状态已变化"));
		expect(csrfFetch).toHaveBeenCalledWith("/api/itsm/events?attention=1&limit=100");
	});

	it("offers the decisions on the head of a stream only, and in the event log too", () => {
		const behind: ItsmEventRecord = { ...stalled, id: "event-10", status: "error", payload: { predecessor: "event-9" } };
		render(page([stalled, behind], [stalled]));
		// event-9 in the attention list and in the log; event-10 waits for it.
		expect(screen.getAllByRole("button", { name: "对方已收到" })).toHaveLength(2);
		expect(screen.getByText("等待同一工单更早的事件先处理")).toBeInTheDocument();
	});

	it("offers no decision for a failed connection test, an inbound rejection, or a reader who cannot manage", () => {
		const test: ItsmEventRecord = { ...stalled, id: "event-t", eventType: "connection.test", ticketId: null, status: "error" };
		const inbound: ItsmEventRecord = { ...stalled, id: "event-i", direction: "inbound", eventType: "security.rejected", status: "error" };
		const { unmount } = render(page([], [test, inbound]));
		expect(screen.queryByRole("button", { name: "重新发送" })).not.toBeInTheDocument();
		unmount();
		render(wrap(<ItsmPageClient header={header} initialConnections={[blocked]} initialEvents={[stalled]} initialAttention={[stalled]} canManage={false} publicBaseUrl="https://example.test" />));
		expect(screen.queryByRole("button", { name: "重新发送" })).not.toBeInTheDocument();
	});

	it("edits a connection through PATCH, sending no secret that was left blank", async () => {
		const user = userEvent.setup();
		render(page([], emptyEvents, [connection]));
		await user.click(screen.getByRole("button", { name: "编辑" }));

		const dialog = screen.getByRole("dialog", { name: "编辑连接：值班 Slack" });
		expect(dialog).toHaveTextContent("入站回调地址不会因编辑而改变");
		const name = screen.getByPlaceholderText("例如：值班 Slack");
		expect(name).toHaveValue("值班 Slack");
		// The channel of an existing connection is fixed.
		expect(screen.getByDisplayValue("Slack")).toBeDisabled();
		await user.clear(name);
		await user.type(name, "值班 Slack 2");
		await user.click(screen.getByRole("button", { name: "保存修改" }));

		await waitFor(() => expect(csrfFetch).toHaveBeenCalledWith("/api/itsm/connections/conn-1", expect.objectContaining({ method: "PATCH" })));
		const sent = JSON.parse(String(vi.mocked(csrfFetch).mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")?.[1]?.body));
		expect(sent).toEqual({ name: "值班 Slack 2", direction: "bidirectional", config: { createOnInbound: true } });
		await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("success", "连接已更新"));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	});

	it("rotates the signing secret alone when only it is typed", async () => {
		const user = userEvent.setup();
		render(page([], emptyEvents, [connection]));
		await user.click(screen.getByRole("button", { name: "编辑" }));
		await user.type(screen.getByLabelText("入站签名密钥"), "rotated-secret");
		await user.click(screen.getByRole("button", { name: "保存修改" }));
		await waitFor(() => expect(csrfFetch).toHaveBeenCalledWith("/api/itsm/connections/conn-1", expect.anything()));
		const sent = JSON.parse(String(vi.mocked(csrfFetch).mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")?.[1]?.body));
		expect(sent.credentials).toEqual({ webhookSecret: "rotated-secret" });
		expect(sent.config).not.toHaveProperty("webhookUrl");
	});
});
