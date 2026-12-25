/**
 * A touch screen whose main pointer is a finger: phones and tablets. Read once per component (a device does not
 * change its main pointer while a page is open). False on the server and in browsers without `matchMedia`.
 */
export function isTouchScreen(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}
