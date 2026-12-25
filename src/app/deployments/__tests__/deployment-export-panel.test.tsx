import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api, apiRequest } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

import { DeploymentExportPanel } from "../deployment-export-panel";

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() }, apiRequest: vi.fn() }));

const exported = {
  export: {
    id: "exp_1",
    name: "vcontrolhub-console",
    manifest: { domain: "console.example.com" },
    files: { "docker-compose.yml": "services: {}\n", "README.md": "# deploy\n" },
  },
};

async function generate() {
  vi.mocked(api.post).mockResolvedValueOnce(exported);
  renderWithI18n(<DeploymentExportPanel />);
  fireEvent.click(screen.getByRole("button", { name: "生成导出包" }));
  return screen.findByTestId("deploy-export-zip");
}

describe("DeploymentExportPanel", () => {
  beforeEach(() => {
    vi.mocked(api.post).mockReset();
    vi.mocked(apiRequest).mockReset();
  });

  it("says why the ZIP download was refused instead of printing the answer's body", async () => {
    // The body of a refusal is the error envelope; it was shown as it came: {"error":"…","code":"FORBIDDEN","message":"…"}.
    const zip = await generate();
    vi.mocked(apiRequest).mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "FORBIDDEN", error: "Forbidden", message: "缺少权限: deployment:export" }), { status: 403 }),
    );
    fireEvent.click(zip);
    const alert = await screen.findByRole("alert");
    expect(apiRequest).toHaveBeenCalledWith("/api/deploy-export/exp_1/zip", { method: "GET", raw: true });
    expect(alert).toHaveTextContent("缺少权限: deployment:export");
    expect(alert).not.toHaveTextContent("FORBIDDEN");
    expect(alert).not.toHaveTextContent("{");
  });

  it("falls back to the status when the answer is not the app's", async () => {
    const zip = await generate();
    vi.mocked(apiRequest).mockResolvedValueOnce(new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 }));
    fireEvent.click(zip);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("下载失败（HTTP 502）");
    expect(alert).not.toHaveTextContent("Bad Gateway");
  });
});
