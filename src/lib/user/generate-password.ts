/**
 * A temporary password for an account an administrator creates or resets. Typed by hand into a hidden field it
 * was easy to mistype and impossible to read back; this one is generated, shown, and copied.
 *
 * Every class the policy may ask for is present (lower and upper case, a digit, a sign it counts as special), so
 * the result passes whatever the settings require. Characters that read alike (l, I, O, 0, 1) are left out: the
 * password is read off a screen and typed again by its owner. Browser-safe: `crypto.getRandomValues` works outside
 * a secure context too.
 */
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";
const SPECIAL = "!@#$%^&*-_=+?";
const ALL = LOWER + UPPER + DIGITS + SPECIAL;

/** The longest password the account endpoints accept. */
const MAX_LENGTH = 128;
const DEFAULT_LENGTH = 16;

/** A uniform index below `limit`, without the bias of a plain modulo. */
function randomIndex(limit: number, random: (buffer: Uint32Array) => Uint32Array): number {
  const ceiling = Math.floor(0x1_0000_0000 / limit) * limit;
  const word = new Uint32Array(1);
  for (;;) {
    random(word);
    if (word[0]! < ceiling) return word[0]! % limit;
  }
}

export function generateStrongPassword(
  minLength = 0,
  random: (buffer: Uint32Array) => Uint32Array = (buffer) => globalThis.crypto.getRandomValues(buffer),
): string {
  const length = Math.min(MAX_LENGTH, Math.max(DEFAULT_LENGTH, minLength));
  const pick = (alphabet: string) => alphabet[randomIndex(alphabet.length, random)]!;
  const characters = [pick(LOWER), pick(UPPER), pick(DIGITS), pick(SPECIAL)];
  while (characters.length < length) characters.push(pick(ALL));
  // Fisher–Yates: the guaranteed classes do not always open the password.
  for (let index = characters.length - 1; index > 0; index--) {
    const other = randomIndex(index + 1, random);
    [characters[index], characters[other]] = [characters[other]!, characters[index]!];
  }
  return characters.join("");
}
