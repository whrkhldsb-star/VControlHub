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
| `command-policy.ts` | Shared approval defaults, fail-closed values, policy keys and the output-masking key |
| `cache-invalidation.ts` | Process-local subscriptions for caches owned by other domains |
| `runtime-definitions.ts`, `runtime-values.ts` | Numeric key inventory, ranges, normalization, environment defaults and summary resolution |
| `runtime.ts`, `runtime-cache.ts`, `runtime-dto.ts` | Database reads, derived runtime configuration, synchronous cache and browser-safe summary types |

## Read and write paths

Validate a public key → normalize its value → check related values in the write transaction → encrypt nonempty secrets → upsert with `updatedBy` → refresh local caches after commit. Use `getAllSettingsMasked` for the form. `getSetting` and `getAllSettings` can return usable credentials.

## Invariants

1. **Keep key spellings stable.** `SettingKey` and `VALID_SETTING_KEYS` describe the same public keys. `getAllSettings` filters them in the query before overlaying stored values on defaults. `normalizeStoredSetting` passes unknown internal keys through; it is not an authorization or allowlist check.
2. **Use one value rule for each write path.** Numeric keys use `normalizeRuntimeSettingValue`, including non-`runtime.` keys. A blank numeric input resets to its definition default; non-finite and out-of-range values fail. A strict read uses the environment/default fallback for an absent or empty row and propagates invalid stored values and read errors. Grant/renewal reads the Full Auto ceiling fresh.
3. **An unset secret stays empty.** `toStoredValue` encrypts nonempty sensitive values. The reader also treats historical encrypted-empty values as unset. Mask only configured secrets; the form's mask is not a new credential. Strip user information from a public offsite endpoint. Test sends use only the channel's fields and do not persist changes.
4. **Bind credentials to their destination.** `setSetting` routes related keys through `setManySettings`. Take `lockSettingBindings` before reading the current group, including when a key is absent. A changed SMTP host/user/port/TLS mode or offsite endpoint/provider/bucket requires clearing or replacing the existing bound credentials. Replaying the old plaintext or ciphertext does not count as rotation.
5. **Validate the merged configuration.** An enabled offsite target needs a prefix; an enabled Telegram channel needs a chat id. The Turnstile pair is checked together. AI-Ops mode/provider/binding writes take the `ai-ops-settings` global transaction lock. A failed batch must not prime a cache with uncommitted values.
6. **Caches are per process.** Single writes, batches and configuration imports call `rememberSaved` after commit. It updates runtime numbers, invalidates affected platform and host-key caches, and runs each matching subscriber once. Command loaders register their approval (including overrides) and output-masking invalidators when loaded. Server bundles in the same process share the subscriptions. In other processes, the next read after expiry triggers a refresh (five seconds for command caches, one minute for synchronous runtime numbers). Startup priming is best effort. Use a fresh or strict read where a stale or default value could extend authority.
7. **Credit the actual writer.** Prefer `updatedBy`. For older rows an audit event must refer to that key and fall within the minute following the stored update; do not credit an earlier edit.

## Tests

`service.test.ts`, `cached-flags.test.ts`, `platform-defaults.test.ts`, `__tests__/notification-test-sends.test.ts` and `__tests__/mail-address-boundaries.test.ts` cover reads, rotation, defaults and test sends. `runtime.test.ts` and `runtime-cache.test.ts` cover numeric resolution and cache refresh. `../command/__tests__/approval-policy-cache-invalidation.test.ts` covers committed writes across bundles. `../__tests__/external-persisted-contracts.test.ts` snapshots both key inventories.

## Known debt (do not copy)

Public keys are declared twice in `schema.ts`. Keep both declarations in sync with `runtime-definitions.ts` when changing numeric keys.
