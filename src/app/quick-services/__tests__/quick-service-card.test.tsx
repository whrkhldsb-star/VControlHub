import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

import { ServiceCard } from "../quick-service-card";
import type { CatalogItem } from "../quick-services-shared";

const item: CatalogItem = {
  id: null, containerId: null, internalPort: null, path: "/", error: null,
  slug: "linuxserver-jellyfin", name: "Jellyfin", icon: "📺", image: "lscr.io/linuxserver/jellyfin:latest", description: "Media server",
  category: "media", defaultPort: 8096, port: null, source: "linuxserver", status: "available", stars: 512, monthlyPulls: 3_400_000,
};
const noop = () => undefined;
const card = (overrides: Partial<typeof item> = {}) => (
  <ServiceCard item={{ ...item, ...overrides }} tab="store" busy={false} onInstall={noop} onStart={noop} onStop={noop} onUpdate={noop} onSync={noop} onUninstall={noop} accessHost="" />
);

describe("ServiceCard popularity", () => {
  it("words monthly pulls as a readable number in the page's language", () => {
    // It divided by a thousand and wrote "k" after it: "3400k 次拉取", and "0k" for anything under five hundred.
    const zh = renderWithI18n(card());
    expect(screen.getByText("每月 340万 次拉取")).toBeInTheDocument();
    expect(screen.getByText("512 个星标")).toBeInTheDocument();
    zh.unmount();
    const small = renderWithI18n(card({ monthlyPulls: 320 }));
    expect(screen.getByText("每月 320 次拉取")).toBeInTheDocument();
    small.unmount();
    renderWithI18n(card(), { locale: "en" });
    expect(screen.getByText("3.4M pulls a month")).toBeInTheDocument();
  });
});

describe("ServiceCard · reset credentials (S2-P1-2)", () => {
  const installed = (overrides: Partial<typeof item>, onResetCredentials?: () => void) => (
    <ServiceCard item={{ ...item, source: "local", status: "running", port: 9000, ...overrides }} tab="installed" busy={false}
      onInstall={noop} onStart={noop} onStop={noop} onUpdate={noop} onSync={noop} onUninstall={noop} onResetCredentials={onResetCredentials} accessHost="" />
  );

  it("offers the reset only for installed apps whose password a new container replaces", () => {
    const supported = renderWithI18n(installed({ slug: "minio", name: "MinIO" }, noop), { locale: "en" });
    expect(screen.getByRole("button", { name: "Reset credentials" })).toBeInTheDocument();
    supported.unmount();
    // PhotoPrism keeps its password in its data directory: a reset would report one that does not work.
    const unsupported = renderWithI18n(installed({ slug: "photoprism", name: "PhotoPrism" }, noop), { locale: "en" });
    expect(screen.queryByRole("button", { name: "Reset credentials" })).not.toBeInTheDocument();
    unsupported.unmount();
    // Mid-install there is no container to recreate.
    const installing = renderWithI18n(installed({ slug: "minio", status: "installing" }, noop), { locale: "en" });
    expect(screen.queryByRole("button", { name: "Reset credentials" })).not.toBeInTheDocument();
    installing.unmount();
    // In the store there is nothing installed to reset.
    renderWithI18n(<ServiceCard item={{ ...item, slug: "minio" }} tab="store" busy={false} onInstall={noop} onStart={noop} onStop={noop} onUpdate={noop} onSync={noop} onUninstall={noop} onResetCredentials={noop} accessHost="" />, { locale: "en" });
    expect(screen.queryByRole("button", { name: "Reset credentials" })).not.toBeInTheDocument();
  });

  it("asks before invalidating the current password", () => {
    const onReset = vi.fn();
    renderWithI18n(installed({ slug: "minio", name: "MinIO" }, onReset), { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Reset credentials" }));
    expect(onReset).not.toHaveBeenCalled();
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/the current password stops working/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(onReset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reset credentials" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Recreate with new password" }));
    expect(onReset).toHaveBeenCalledOnce();
  });
});
