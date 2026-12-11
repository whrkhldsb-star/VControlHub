# Settings domain (`src/lib/settings`)

Read this before changing settings, numeric runtime controls, configuration imports or credential handling. When you change an invariant, update this file in the same commit.

## What it owns

Platform-wide string values in `Setting`, their public allowlist, defaults, validation, secret handling and process-local cache updates. Other components also store private records in this table. A row's existence does not make it a public setting.

| File | Owns |
|---|---|
| `schema.ts`, `field-predicates.ts` | Accepted keys, value schemas, browser-safe field rules, secret classification and mask |
| `service.ts` | Reads, writes, writer metadata, masked projection and notification tests |
| `bindings.ts` | Related-key lock, merged validation and destination/credential binding |
| `prime.ts`, `cached-flags.ts`, `platform-defaults.ts` | Process startup, synchronous policy flags, locale and theme defaults |
| `../runtime-settings/service.ts`, `../runtime-settings/cached.ts` | Numeric ranges, environment defaults, strict reads and synchronous cache |

## Read and write paths

Validate a public key → normalize its value → check related values in the write transaction → encrypt nonempty secrets → upsert with `updatedBy` → refresh local caches after commit. Use `getAllSettingsMasked` for the form. `getSetting` and `getAllSettings` can return usable credentials.

## Invariants

1. **Keep key spellings stable.** `SettingKey` and `VALID_SETTING_KEYS` describe the same public keys. `getAllSettings` filters them in the query before overlaying stored values on defaults. `normalizeStoredSetting` passes unknown internal keys through; it is not an authorization or allowlist check.
2. **Use one value rule for each write path.** Numeric keys use `normalizeRuntimeSettingValue`, including non-`runtime.` keys. A blank numeric input resets to its definition default; non-finite and out-of-range values fail. A strict read uses the environment/default fallback for an absent or empty row and propagates invalid stored values and read errors. Grant/renewal reads the Full Auto ceiling fresh.
3. **An unset secret stays empty.** `toStoredValue` encrypts nonempty sensitive values. The reader also treats historical encrypted-empty values as unset. Mask only configured secrets; the form's mask is not a new credential. Strip user information from a public offsite endpoint. Test sends use only the channel's fields and do not persist changes.
4. **Bind credentials to their destination.** `setSetting` routes related keys through `setManySettings`. Take `lockSettingBindings` before reading the current group, including when a key is absent. A changed SMTP host/user/port/TLS mode or offsite endpoint/provider/bucket requires clearing or replacing the existing bound credentials. Replaying the old plaintext or ciphertext does not count as rotation.
5. **Validate the merged configuration.** An enabled offsite target needs a prefix; an enabled Telegram channel needs a chat id. The Turnstile pair is checked together. AI-Ops mode/provider/binding writes take the `ai-ops-settings` global transaction lock. A failed batch must not prime a cache with uncommitted values.
6. **Caches are per process.** `rememberSaved` updates runtime numbers and invalidates the affected platform, host-key, approval and output-masking caches. Startup priming is best effort. Use a fresh or strict read where a stale or default value could extend authority.
7. **Credit the actual writer.** Prefer `updatedBy`. For older rows an audit event must refer to that key and fall within the minute following the stored update; do not credit an earlier edit.

## Tests

`service.test.ts`, `cached-flags.test.ts`, `platform-defaults.test.ts`, `__tests__/notification-test-sends.test.ts` and `__tests__/mail-address-boundaries.test.ts` cover reads, rotation, defaults and test sends. `../__tests__/external-persisted-contracts.test.ts` snapshots both key inventories.

## Known debt (do not copy)

Public keys are declared twice, and runtime definitions live in a second module. Check both registries before changing a key. A cache invalidation in the web process does not synchronously reach a worker process.
