/**
 * Preserve DTO keys, readonly tuples and optional fields while checking every value. `JSON.stringify` writes a
 * `Date` as its ISO-8601 string; `bigint` throws, and symbols and functions vanish, so those must be converted first.
 * Arrays are checked by element, so array-like interfaces (Prisma's `JsonArray`) are not mistaken for objects.
 * `unknown` passes: that is the content of a JSON column, on its way back to JSON. A field under a symbol never leaves
 * the server, so it is not looked at.
 */
export type JsonSafe<T> =
  unknown extends T ? T :
  T extends string | number | boolean | null | undefined | Date ? T :
  T extends (...args: never[]) => unknown ? never :
  T extends readonly unknown[] ? (
    number extends T["length"]
      ? T extends unknown[] ? JsonSafe<T[number]>[] : readonly JsonSafe<T[number]>[]
      : { [K in keyof T]: JsonSafe<T[K]> }
  ) :
  T extends object ? { [K in keyof T as K extends symbol ? never : K]: JsonSafe<T[K]> } :
  never;

export function jsonResponse<T>(data: T & JsonSafe<T>, init?: ResponseInit): Response {
  return Response.json(data, init);
}
