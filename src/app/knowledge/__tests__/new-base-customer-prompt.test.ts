import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), "utf8");

describe("S1 shard 1 polish on this HEAD", () => {
  it("asks for the customer of a new knowledge base when all customers are selected", () => {
    const client = read("src/app/knowledge/knowledge-client.tsx");
    expect(client).toMatch(/id="knowledge-base-customer"/);
    expect(client).toMatch(/needsCustomer && customerId \? \{ teamId: customerId \} : \{\}/);
  });
});
