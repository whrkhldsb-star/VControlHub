import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CreateAnnouncementForm } from "@/app/announcements/create-announcement-form";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const request = vi.fn<typeof fetch>();
const close = vi.fn();
const identity = document.documentElement.dataset;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", request);
  identity.preferencesUser = "author/赵";
  identity.preferencesTeam = "blue";
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete identity.preferencesUser;
  delete identity.preferencesTeam;
  document.cookie = "csrf_token=; Max-Age=0; path=/";
});

function session(user = "author/赵", team = "blue") {
  return Response.json({}, { headers: {
    "X-Preferences-User": encodeURIComponent(user),
    "X-Preferences-Team": `team:${team}`,
  } });
}

async function expiredDraft() {
  const user = userEvent.setup();
  request.mockResolvedValueOnce(Response.json({ error: "Expired" }, { status: 401 }));
  renderWithI18n(<CreateAnnouncementForm onClose={close} />);
  await user.type(screen.getByLabelText("标题"), "维护时间");
  await user.type(screen.getByLabelText("内容"), "今晚");
  await user.selectOptions(screen.getByLabelText("类型"), "warning");
  fireEvent.change(screen.getByLabelText("生效时间"), { target: { value: "2031-01-02T03:04" } });
  const submit = () => user.click(screen.getByRole("button", { name: "发布公告" }));
  await submit();
  const link = await screen.findByRole("link", { name: "在新标签页重新登录" });
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAttribute("href", "/login");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  expect(screen.getByRole("alert")).toHaveTextContent("草稿仍在本页");
  return { user, submit };
}

it("keeps a draft editable and publishes the latest fields just once after a manual same-account retry", async () => {
  const { user, submit } = await expiredDraft();
  await user.type(screen.getByLabelText("内容"), "八点");
  document.cookie = "csrf_token=renewed; path=/";
  fireEvent.focus(window);
  expect(request).toHaveBeenCalledOnce();
  request.mockResolvedValueOnce(session()).mockResolvedValueOnce(Response.json({ id: "a" }, { status: 201 }));
  await submit();
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(refresh).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenNthCalledWith(2, "/api/preferences", expect.objectContaining({ cache: "no-store", redirect: "error" }));
  const [, init] = request.mock.calls[2]!;
  expect(init?.method).toBe("POST");
  const headers = new Headers(init?.headers);
  expect(headers.get("x-vch-expected-user")).toBe(encodeURIComponent("author/赵"));
  expect(headers.get("x-vch-expected-team")).toBe("team:blue");
  expect(headers.get("x-csrf-token")).toBe("renewed");
  expect(JSON.parse(String(init?.body))).toMatchObject({
    title: "维护时间", content: "今晚八点", // On the platform's clock (Asia/Shanghai), whatever the browser's is.
    type: "warning", startsAt: "2031-01-01T19:04:00.000Z",
  });
});

it("blocks a different account, a different customer and unverified retries without sending the draft", async () => {
  const { submit } = await expiredDraft();
  identity.preferencesUser = "other";
  request.mockResolvedValueOnce(session("other"));
  await submit();
  expect(screen.getByRole("alert")).toHaveTextContent("另一个账号");
  expect(screen.getByRole("link", { name: "在新标签页重新登录" })).toBeVisible();
  request.mockResolvedValueOnce(session("author/赵", "green"));
  await submit();
  expect(screen.getByRole("alert")).toHaveTextContent("当前客户已变更");
  request.mockRejectedValueOnce(new TypeError("offline"));
  await submit();
  expect(screen.getByRole("alert")).toHaveTextContent("暂时无法核对");
  request.mockResolvedValueOnce(Response.json({}));
  await submit();
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await submit();
  expect(screen.getByRole("alert")).toHaveTextContent("登录已过期");
  expect(request.mock.calls.map(([path]) => path)).toEqual(["/api/announcements", ...Array(5).fill("/api/preferences")]);
  expect(screen.getByLabelText("标题")).toHaveValue("维护时间");
  expect(screen.getByLabelText("内容")).toHaveValue("今晚");
  expect(close).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

it("requires the original identity even if an account becomes available after expiry", async () => {
  delete identity.preferencesUser;
  const { submit } = await expiredDraft();
  identity.preferencesUser = "other";
  await submit();
  expect(screen.getByRole("alert")).toHaveTextContent("暂时无法核对");
  expect(request).toHaveBeenCalledOnce();
});
