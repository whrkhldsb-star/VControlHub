# Crypto (`src/lib/crypto`)

Read this before changing how a credential is stored or read. When you change an invariant, update this file in the same commit.

## What it owns

The envelope every stored secret uses: AES-256-GCM with a key derived by scrypt from `ENCRYPTION_KEY` and a random salt of its own, written by `encrypt()` as `salt:iv:tag:ciphertext` (four canonical base64 segments, the first three 16 bytes; the ciphertext of an empty string is empty). `json-credentials.ts` wraps it for the `credentialsEnc` columns of ITSM and cloud billing.

| File | Owns |
|---|---|
| `service.ts` | `encrypt`, `decrypt`, `isEncrypted`, `StoredSecretError`, the derived-key cache, and the dated opener of three-segment ciphertext |
| `json-credentials.ts` | Credentials objects sealed as JSON |
| `sha256-file.ts` | File digests (no secrets) |

## Invariants

1. **A reader opens only the envelope.** `decrypt` refuses anything else: plain text and other formats as `not-sealed`, an envelope that does not authenticate with this installation's key as `unreadable`, through a `StoredSecretError` or the caller's own error (`refused`). The readers of server passwords, SSH keys and passphrases, TOTP seeds, AI keys, JSON credentials, ITSM config and platform settings (`openSettingSecret`, whose error names the setting) never hand a stored value on as the secret.
2. **Input from outside this release's stored form goes through one place.** Configuration packages are files from outside the hub and may carry plain text or older ciphertext; `openIncomingSecret` and `sealIncomingSecret` (with `sealIncomingServerPassword` in `src/lib/ssh/ssh-key-crypto.ts`) open or seal them. This is permanent input handling, except the three-segment branch.
3. **Account for every stored envelope.** `scripts/release-migrate.mjs` runs `scripts/seal-stored-secrets.ts` under its lock. An upgrade seals plain text and older ciphertext, clears empty platform secrets and moves ITSM config secrets into the sealed credentials. `--rotate-encryption-key` authenticates every stored envelope before writing, compares each original at the write and scans again until no value needs the previous key. Add every new store to `ROTATION_COLUMNS` in `scripts/lib/stored-secrets.ts` and exercise its writer in the rotation tests.
4. **Three-segment ciphertext has a removal date.** `LEGACY_SALT` (`compat(remove by 2027-06-30)`) serves only the release step and imports of packages exported before 2026-07-24. When it goes, both refuse such values explicitly.
5. **Never generate a key for data that outlives the process.** `getPassphrase` makes a throwaway key only for development; the release step refuses to seal without `ENCRYPTION_KEY`.
6. **One write key.** During rotation readers try `ENCRYPTION_KEY` first and `ENCRYPTION_KEY_PREVIOUS` only after authentication fails. New seals always use the current key. Imports and sync snapshots copying a stored envelope use `resealStoredSecret` to avoid reintroducing an old seal.

## Tests

`__tests__/service.test.ts` covers the envelope, the refusals and the incoming helpers. `scripts/__tests__/seal-stored-secrets.integration.test.ts` covers the release step on every old shape, a second run, the refusal and a concurrent rewrite. `scripts/__tests__/stored-envelope-writers.test.ts` tracks sealing calls and `scripts/__tests__/rotate-stored-secrets.integration.test.ts` opens the migrated database after removing the previous key.
