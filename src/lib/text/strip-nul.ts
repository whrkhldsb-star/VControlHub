const NUL = "\u0000";
const REPLACEMENT = "�";

/**
 * Replace U+0000, which PostgreSQL `text` and `jsonb` refuse to store. Output of a remote command is
 * arbitrary bytes (`cat /proc/1/environ`, `tar c` aimed at stdout), and one NUL turned a command that
 * succeeded into a failed write.
 */
export function stripNul(value: string): string {
  return value.includes(NUL) ? value.replaceAll(NUL, REPLACEMENT) : value;
}

/** `stripNul` over every string (and object key) of a JSON-like value; the value itself when nothing changed. */
export function stripNulDeep<T>(value: T): T {
  if (typeof value === "string") return stripNul(value) as T;
  if (value === null || typeof value !== "object") return value;
  if (!containsNul(value)) return value;
  // Explicit postorder traversal: a depth cutoff left NULs in otherwise valid
  // inbound JSON, while unbounded recursion would exhaust the JS call stack.
  const frame = (input: object) => ({ input, entries: Object.entries(input) as [string, unknown][], index: 0,
    next: (Array.isArray(input) ? new Array(input.length) : {}) as Record<string, unknown>, changed: false });
  const stack = [frame(value)];
  const active = new Set<object>([value]);
  const assign = (parent: ReturnType<typeof frame>, key: string, original: unknown, clean: unknown) => {
    const name = stripNul(key);
    if (key !== name || original !== clean) parent.changed = true;
    Object.defineProperty(parent.next, name, { value: clean, enumerable: true, writable: true, configurable: true });
  };
  while (stack.length) {
    const top = stack[stack.length - 1]!;
    const entry = top.entries[top.index++];
    if (!entry) {
      const result = top.changed ? top.next : top.input;
      active.delete(top.input);
      stack.pop();
      const parent = stack[stack.length - 1];
      if (!parent) return result as T;
      assign(parent, parent.entries[parent.index - 1]![0], top.input, result);
      continue;
    }
    const [key, item] = entry;
    if (item !== null && typeof item === "object") {
      if (active.has(item)) throw new TypeError("Expected acyclic JSON");
      active.add(item);
      stack.push(frame(item));
    } else assign(top, key, item, typeof item === "string" ? stripNul(item) : item);
  }
  return value;
}

/** Whether a parsed JSON value holds U+0000 in a string or an object key. */
export function containsNul(value: unknown): boolean {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (current.includes(NUL)) return true;
    } else if (current !== null && typeof current === "object") {
      if (seen.has(current)) continue;
      seen.add(current);
      if (Array.isArray(current)) {
        for (const item of current) pending.push(item);
        continue;
      }
      for (const [key, item] of Object.entries(current)) {
        if (key.includes(NUL)) return true;
        pending.push(item);
      }
    }
  }
  return false;
}
