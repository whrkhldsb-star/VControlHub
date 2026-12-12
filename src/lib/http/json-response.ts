/** Preserve DTO keys, readonly tuples and optional fields while checking every value. */
export type JsonSafe<T> =
  T extends string | number | boolean | null | undefined ? T :
  T extends Date | ((...args: never[]) => unknown) ? never :
  T extends object ? { [K in keyof T]: K extends symbol ? never : JsonSafe<T[K]> } :
  never;

export function jsonResponse<T>(data: T & JsonSafe<T>, init?: ResponseInit): Response {
  return Response.json(data, init);
}
