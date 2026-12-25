import { timingSafeEqual } from "node:crypto";

/** Whether two secrets are equal, in a time that does not tell how much of them agrees. Another length is false at once. */
export function timingSafeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8"), right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
