/** Only these resolved modules may be imported from outside each listed domain. */
export const DOMAIN_PUBLIC_ENTRIES: ReadonlyMap<string, readonly string[]> = new Map([
  ["storage", ["src/lib/storage/index.ts", "src/lib/storage/client.ts"]],
]);
