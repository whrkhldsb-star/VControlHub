// @vitest-environment node
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../api-client";
import { asAnswered, keepAnswerBehindCloudflare } from "../answered-status";

let server: Server | undefined;
afterEach(() => new Promise<void>((done) => { if (server) server.close(() => done()); else done(); server = undefined; }));

async function serve(answer: RequestListener) {
  server = createServer((req, res) => { keepAnswerBehindCloudflare(req, res); answer(req, res); });
  await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/docker/containers`;
}
const json = (status: number, body: object): RequestListener => (_req, res) => { res.statusCode = status; res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify(body)); };
const throughCloudflare = { headers: { "cf-ray": "8f1-LHR" } };

describe("an answer with a reason, sent through Cloudflare", () => {
  it("leaves under a status that is passed on, and is read as the one it was", async () => {
    for (const status of [502, 504]) {
      const url = await serve(json(status, { code: "EXTERNAL_SERVICE_ERROR", message: "Docker 没有运行" }));
      const response = await fetch(url, throughCloudflare);
      expect(response.status).toBe(424);
      expect(response.headers.get("x-answered-status")).toBe(String(status));
      const answered = asAnswered(response);
      expect(answered.status).toBe(status);
      expect(await answered.json()).toMatchObject({ message: "Docker 没有运行" });
      await expect(api.get(url, throughCloudflare)).rejects.toMatchObject({ name: "ApiError", status, message: "Docker 没有运行" });
      await new Promise<void>((done) => server!.close(() => done()));
      server = undefined;
    }
  });

  it("also when the head is written by hand, with its reason phrase and headers", async () => {
    const url = await serve((_req, res) => { res.setHeader("content-type", "application/problem+json"); res.writeHead(502, "Bad Gateway", { "x-kept": "1" }); res.end("{}"); });
    const response = await fetch(url, throughCloudflare);
    expect([response.status, response.statusText, response.headers.get("x-kept")]).toEqual([424, "Failed Dependency", "1"]);
  });

  it("is left alone without Cloudflare in front, with any other status, and when it is no JSON", async () => {
    expect((await fetch(await serve(json(502, {})))).status).toBe(502);
    server!.closeAllConnections();
    for (const [status, type] of [[503, "application/json"], [409, "application/json"], [502, "text/html"]] as const) {
      const url = await serve((_req, res) => { res.statusCode = status; res.setHeader("content-type", type); res.end("{}"); });
      const response = await fetch(url, throughCloudflare);
      expect(response.status).toBe(status);
      expect(response.headers.has("x-answered-status")).toBe(false);
      server!.closeAllConnections();
    }
  });

  it("does not take a failed dependency of somebody else for one of these", () => {
    const other = new Response("{}", { status: 424 });
    expect(asAnswered(other)).toBe(other);
    const claimed = new Response("{}", { status: 424, headers: { "x-answered-status": "200" } });
    expect(asAnswered(claimed)).toBe(claimed);
  });
});
