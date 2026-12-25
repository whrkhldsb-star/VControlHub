import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { MediaImageUploadPanel } from "../media-image-upload-panel";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/media", useSearchParams: () => new URLSearchParams() }));

describe("MediaImageUploadPanel", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks for the page again once a picture came in, and not when none did", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ nodes: [] });
    const post = vi.spyOn(api, "post").mockRejectedValueOnce(new Error("图片解码失败")).mockResolvedValue({});
    render(<MediaImageUploadPanel />);
    const choose = (name: string) => fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File([name], name, { type: "image/png" })] },
    });

    choose("bad.png");
    expect(await screen.findByText("上传失败：1 张都未上传")).toBeInTheDocument();
    expect(router.refresh).not.toHaveBeenCalled();

    choose("ok.png");
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledTimes(2);
  });
});
