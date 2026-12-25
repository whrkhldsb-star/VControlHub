import { instruction } from "./protocol";

/** More keys than any keyboard holds down at once: beyond it nobody is typing. */
const MAX_KEYS = 64;

/**
 * The keys and mouse buttons a browser holds down on a desktop. When the
 * browser goes and the desktop stays, they would stay down for whoever comes
 * back to it: a Ctrl held while the network dropped turned every letter into
 * a shortcut.
 */
export class HeldInput {
  private readonly keys = new Set<string>();
  private pointer: { x: string; y: string } | undefined;

  /** A validated `key` or `mouse` instruction of the browser. */
  track([op, first = "", second = "", mask]: string[]) {
    if (op === "mouse") this.pointer = mask === "0" ? undefined : { x: first, y: second };
    else if (second === "0") this.keys.delete(first);
    else if (this.keys.size < MAX_KEYS) this.keys.add(first);
  }

  /** The instructions that let go of all of them; empty when nothing is held. */
  letGo(): string {
    const released = [...this.keys].map((key) => instruction("key", key, "0")).join("")
      + (this.pointer ? instruction("mouse", this.pointer.x, this.pointer.y, "0") : "");
    this.keys.clear();
    this.pointer = undefined;
    return released;
  }
}
