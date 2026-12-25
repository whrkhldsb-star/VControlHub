import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  csrfFetch: vi.fn(),
  push: vi.fn(),
  verifyPassword: vi.fn(),
  bindingCheck: vi.fn(),
  prisma: {
    $transaction: vi.fn(),
    auditLog: { findMany: vi.fn(), count: vi.fn(), groupBy: vi.fn() },
    commandTemplate: { count: vi.fn(), findMany: vi.fn(), createMany: vi.fn() },
    commandRequest: { findMany: vi.fn() },
    user: { findUnique: vi.fn() },
    setting: { findMany: vi.fn(), findUnique: vi.fn() },
  },
}));

import { quickServiceSearchHref } from "@/app/api/search/quick-service-href";
import { buildQuickServiceViewModel, localizeCatalogItem } from "@/app/quick-services/quick-services-shared";
import { SERVICE_CATALOG } from "@/lib/quick-service/catalog";
import { zh as quickServicesZh, en as quickServicesEn } from "@/lib/i18n/dictionaries/quick-services";
import { makeT } from "@/lib/i18n/make-t";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

describe("S5-P2-1 (polish): a quick service hit opens the page filtered to it, on the tab that lists it", () => {
  it("links installed apps to the installed tab of their server, built-in ones to the store, others to the community tab", () => {
    expect(quickServiceSearchHref({ tab: "installed", slug: "halo", name: "Halo Blog", serverId: "srv_1" })).toBe("/quick-services?tab=installed&q=halo&server=srv_1");
    expect(quickServiceSearchHref({ tab: "store", slug: "halo", name: "Halo Blog" })).toBe("/quick-services?q=halo");
    expect(quickServiceSearchHref({ tab: "community", slug: "ls-heimdall", name: "Heimdall" })).toBe("/quick-services?tab=community&q=Heimdall");
  });

  it("finds every built-in app with the page's own filter, in both languages", () => {
    const translate = (locale: "zh" | "en") => (key: string) => makeT({ zh: quickServicesZh, en: quickServicesEn })(key, locale);
    for (const locale of ["zh", "en"] as const) {
      const catalog = SERVICE_CATALOG.map((item) => localizeCatalogItem({ ...item, status: "available" } as never, translate(locale)));
      for (const item of SERVICE_CATALOG) {
        const query = new URL(quickServiceSearchHref({ tab: "store", slug: item.slug, name: item.name }), "http://x").searchParams.get("q")!;
        const listed = Object.values(buildQuickServiceViewModel(catalog as never, [], "store", query).grouped).flat() as Array<{ slug: string }>;
        expect(listed.map((row) => row.slug), `${locale} ${item.slug} by "${query}"`).toContain(item.slug);
      }
    }
  });
});
