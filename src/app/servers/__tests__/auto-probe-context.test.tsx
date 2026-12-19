import { act, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";
import { preferencesStorageKey } from "@/lib/preferences/cache-scope";
import { writeUserPreferencesCache } from "@/lib/preferences/browser-cache";
import { AutoProbeProvider, useAutoProbeSettings } from "../auto-probe-context";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

function Snapshot() {
  const { hydrated, enabled, rdpEnabled } = useAutoProbeSettings();
  return <output>{hydrated ? JSON.stringify([enabled, rdpEnabled]) : "loading"}</output>;
}

afterEach(() => localStorage.removeItem(preferencesStorageKey()));

it("keeps automatic probes off when preferences are unavailable and follows later preference changes", async () => {
  vi.mocked(api.get).mockRejectedValueOnce(new Error("offline"));
  renderWithI18n(<AutoProbeProvider><Snapshot /></AutoProbeProvider>);
  expect(await screen.findByText("[false,false]")).toBeVisible();
  act(() => { writeUserPreferencesCache({ autoProbeEnabled: true, rdpAutoProbe: false }); });
  expect(screen.getByText("[true,false]")).toBeVisible();
});
