import { expect, type APIRequestContext, type Page } from "@playwright/test";

export async function startMediaScan(page: Page) {
  const queued = page.waitForResponse(r => {
    const url = new URL(r.url());
    return r.request().method() === "POST" && url.pathname === "/api/media" && url.searchParams.get("job") === "1";
  });
  await page.getByRole("button", { name: /扫描媒体索引|Scan media index/i }).click();
  const response = await queued;
  expect(response.status()).toBe(202);
  const { job } = await response.json();
  expect(job.id).toEqual(expect.any(String));
  return { id: job.id as string, url: response.url() };
}

export async function waitForMediaScan(api: APIRequestContext, id: string, scope?: string) {
  const params = new URLSearchParams({ job: "1", id, ...(scope ? { scope } : {}) });
  await expect.poll(async () => {
    const response = await api.get(`/api/media?${params}`);
    expect(response.status()).toBe(200);
    const { job } = await response.json();
    expect(job.id).toBe(id);
    if (job.status === "FAILED") throw Error(`Scan ${id} failed: ${job.error}`);
    return job;
  }, { timeout: 90_000, intervals: [300, 750, 1500] }).toMatchObject({ status: "COMPLETED", result: { indexing: { partial: false, errorCount: 0 } } });
}
