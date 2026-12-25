import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), addToast: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: mocks.get, post: mocks.post } }));
vi.mock("@/components/toast-provider", async (original) => ({ ...await original<typeof import("@/components/toast-provider")>(), useToast: () => ({ addToast: mocks.addToast }) }));

import { AlertChannelUse } from "../alert-channel-use";

let channels: Array<{ channel: string; rules: number; using: number }>;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockImplementation(async () => ({ channels }));
});

describe("whether the platform's rules send to a channel", () => {
  it("says under a channel that no rule sends there, and one press makes them all", async () => {
    channels = [{ channel: "wechat", rules: 5, using: 0 }, { channel: "email", rules: 5, using: 5 }];
    mocks.post.mockImplementation(async () => { channels = [{ channel: "wechat", rules: 5, using: 5 }]; return { changed: 5 }; });
    const changed = vi.fn();
    render(<AlertChannelUse channel="wechat" onChanged={changed} />);
    expect(await screen.findByText(/微信已开通，但通知你的告警规则没有一条会发到那里/)).toBeInTheDocument();
    expect(screen.queryByText(/邮件/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "让全部规则都发到微信" }));
    expect(mocks.post).toHaveBeenCalledWith("/api/alert-rules/channels", { channel: "wechat" });
    expect(await screen.findByText("通知你的 5 条告警规则都会发到微信。")).toBeInTheDocument();
    expect(mocks.addToast).toHaveBeenCalledWith("success", "5 条告警规则现在也会发到微信", expect.anything());
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  });

  it("names on the rules page only a channel nothing is sent to: a rule left out on purpose is no mistake", async () => {
    channels = [{ channel: "qq", rules: 5, using: 0 }, { channel: "email", rules: 5, using: 3 }];
    render(<AlertChannelUse onlyUnused />, { locale: "en" });
    expect(await screen.findByText(/QQ is set up, but none of the alert rules that tell you sends there/)).toBeInTheDocument();
    expect(screen.queryByText(/Email/)).not.toBeInTheDocument();
  });

  it("shows nothing for a channel that is not set up", async () => {
    channels = [];
    render(<AlertChannelUse channel="qq" />);
    await waitFor(() => expect(mocks.get).toHaveBeenCalled());
    expect(screen.queryByText(/告警规则/)).not.toBeInTheDocument();
  });
});
