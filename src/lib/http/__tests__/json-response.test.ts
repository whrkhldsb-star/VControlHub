import { expect, expectTypeOf, it } from "vitest";
import { jsonResponse, type JsonSafe } from "../json-response";

it("preserves the JSON body and response options for safe DTOs", async () => {
  type Row = { sizeBytes: string; count: number; note?: string };
  const row: JsonSafe<Row> = { sizeBytes: "123", count: 42 };
  const response = jsonResponse({ rows: [row] as const, next: null, omitted: undefined }, {
    status: 201, headers: { "Cache-Control": "no-store" },
  });
  expect(response.status).toBe(201);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({ rows: [row], next: null });
});

it("catches the bigint serialization failures at compile time", () => {
  const aggregate: { total: bigint } = { total: BigInt(123) };
  // @ts-expect-error Convert byte counts to decimal strings.
  expect(() => jsonResponse({ sizeBytes: BigInt(123) })).toThrow(/BigInt/i);
  // @ts-expect-error Prisma aggregates can contain nested bigint values.
  expect(() => jsonResponse({ rows: [aggregate] })).toThrow(/BigInt/i);
});

it("sends dates as their ISO-8601 strings, nested or nullable", async () => {
  const createdAt = new Date("2026-12-01T08:30:00.000Z");
  const response = jsonResponse({ createdAt, rows: [{ completedAt: null as Date | null, startedAt: createdAt }] });
  expect(await response.json()).toEqual({
    createdAt: "2026-12-01T08:30:00.000Z", rows: [{ completedAt: null, startedAt: "2026-12-01T08:30:00.000Z" }],
  });
});

it("passes a stored JSON value on and keeps what stands under a symbol on the server", async () => {
  const endpoint = Symbol("endpoint");
  const stored: Record<string, unknown> = { source: "cron", at: ["03:00"] };
  expect(await jsonResponse({ stored, [endpoint]: () => "10.0.0.1" }).json()).toEqual({ stored });
});

it("requires explicit conversion of symbols and functions in nested DTOs", () => {
  type Unsafe = { createdAt: Date; rows: readonly [{ callback: () => number; key: symbol; at: Date | null }] };
  expectTypeOf<JsonSafe<Unsafe>>().toEqualTypeOf<{
    createdAt: Date; rows: readonly [{ callback: never; key: never; at: Date | null }];
  }>();
  expectTypeOf<JsonSafe<{ id: bigint }>>().toEqualTypeOf<{ id: never }>();
});
