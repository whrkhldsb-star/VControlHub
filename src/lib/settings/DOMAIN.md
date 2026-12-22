# Settings domain (`src/lib/settings`)

Read this before changing settings, numeric runtime controls, configuration imports or credential handling. When you change an invariant, update this file in the same commit.

## What it owns

Platform-wide string values in `Setting`, their public allowlist, defaults, validation, secret handling and process-local cache updates. Other components also store private records in this table, registered by prefix in `internal-keys.ts`. A row's existence does not make it a public setting: a configuration export carries and an import writes only `PORTABLE_SETTING_KEYS` (`portable-keys.ts`), the public registry minus private keys. Operational state with its own lifecycle belongs in a typed table, not in this one.

| File | Owns |
|---|---|
| `schema.ts`, `field-predicates.ts` | Accepted keys, value schemas, browser-safe field rules, secret classification and mask |
| `service.ts` | Reads, writes, writer metadata, masked projection and notification tests |
| `secrets.ts` | Opening a stored secret setting, and `SettingSecretError` for one that does not open |
| `bindings.ts` | Related-key lock, merged validation and destination/credential binding |
| `turnstile.ts` | Effective pair, lock-free secret check and bounded retries |
| `offsite-schema.ts`, `offsite.ts` | Pure stored-config parsing and the separate offsite load/save operations |
| `prime.ts`, `cached-flags.ts`, `platform-defaults.ts` | Process startup, synchronous policy flags, locale and theme defaults |
| `command-policy.ts` | Shared approval defaults, fail-closed values, policy keys, override scopes, the stored policy-evidence shape and the output-masking key |
| `cache-invalidation.ts` | Process-local subscriptions for caches owned by other domains |
| `runtime-definitions.ts`, `runtime-values.ts` | Numeric key inventory, ranges, normalization, environment defaults and summary resolution |
| `smtp-transport.ts`, `telegram-transport.ts`, `push-transport.ts`, `qq-binding.ts` | One message through a channel, for the test button and for `lib/notification`; finding a QQ recipient |
| `runtime.ts`, `runtime-cache.ts`, `runtime-dto.ts` | Database reads, derived runtime configuration, synchronous cache and browser-safe summary types |

## Read and write paths

Validate a public key → normalize its value → preflight Turnstile if applicable → check related values in the write transaction → encrypt nonempty secrets → upsert with `updatedBy` → refresh local caches after commit. Use `getAllSettingsMasked` for the form: it reads the stored rows and opens no secret, so a stored secret shows as set whatever it holds. `getSetting` and `getSettings(keys)` return usable credentials; a consumer (mail, Telegram, offsite storage, Turnstile, the channel tests) reads only its own keys, so another channel's secret never stops it.

## Invariants

1. **Define each public key once.** `schema.ts` combines its string fields, the browser-safe secret formats in `field-predicates.ts` and `RUNTIME_SETTING_DEFINITIONS`. They determine the `SettingKey` type and validator, `VALID_SETTING_KEYS`, defaults and value rules. Secret formats also drive encryption and masking. Historical secret patterns protect private rows without admitting them to the public registry. `getSettings` and `getAllSettingsMasked` filter the query before overlaying stored values on defaults. `normalizeStoredSetting` passes private keys through.
2. **Use one value rule for each write path.** Numeric keys use `normalizeRuntimeSettingValue`, including non-`runtime.` keys. A blank numeric input resets to its definition default; non-finite and out-of-range values fail. A strict read uses the environment/default fallback for an absent or empty row and propagates invalid stored values and read errors. Runtime summaries read the definition's boolean `requiresRestart` directly. The `applies` text is for display. Grant and renewal read the Full Auto ceiling fresh.
3. **An unset secret stays empty.** `toStoredValue` encrypts nonempty sensitive values. Every reader opens a stored secret through `openSettingSecret`, which accepts only that envelope (an envelope of an empty string reads as unset) and refuses plain text, older ciphertext and another key's envelope with a `SettingSecretError` naming the key, never the value, through the consumer's own error path (the delivery result, the test button, the backup run, the save). No stored text is ever used as the secret; the release step `scripts/seal-stored-secrets.ts` sealed the plain-text secrets of older releases and cleared their encrypted empty ones. Mask only configured secrets; the form's mask is not a new credential. Strip user information from a public offsite endpoint. Test sends use only the channel's fields and do not persist changes.
4. **Bind credentials to their destination.** `setSetting` routes related keys through `setManySettings`. Take `lockSettingBindings` before the authoritative read of the current group, including absent keys. A changed SMTP host/user/port/TLS mode, WeChat push service, QQ bot or offsite endpoint/provider/bucket requires clearing or replacing the existing bound credentials. Replaying the old plaintext or ciphertext does not count as rotation; a stored secret that does not open has no plaintext to replay, so a typed value replaces it.
5. **Validate the merged configuration.** An enabled offsite target needs a prefix. A channel that is switched on needs what it cannot send without (`CHANNEL_NEEDS`): Telegram a chat id, WeChat a key, QQ a bot and a recipient. Bindings use the pure offsite schema, which loads no persistence code. AI-Ops mode/provider/binding writes take the `ai-ops-settings` global lock.
6. **Keep Turnstile HTTP outside locks.** Both `setManySettings` and configuration imports preflight the effective site key and plaintext secret before opening the transaction or acquiring advisory locks. Recompute the pair under the settings table lock, including the import's overwrite and redaction rules. A mismatch rolls back the attempt and releases all locks before checking the replacement. Stop after three mismatched attempts. A nonempty staged secret is checked even without a site key. Clearing a key never depends on the previous secret. Only an explicit invalid-secret response blocks the secret check. The API owns the one-time widget proof. Retries use only the repeatable secret check.
7. **Caches are per process.** Single writes, batches and configuration imports call `rememberSaved` after commit. It updates runtime numbers, invalidates affected platform and host-key caches, and runs each matching subscriber once. Command loaders register their approval (including overrides) and output-masking invalidators when loaded. Server bundles in the same process share the subscriptions. In other processes, the next read after expiry triggers a refresh (five seconds for command caches, one minute for synchronous runtime numbers). Startup priming reads all runtime numbers in one strict query. Validate the batch before publishing any of it. Preserve newer saves and resets with generation guards. A failed prime keeps the previous snapshot. Use a fresh or strict read where a stale or default value could extend authority.
8. **Credit the actual writer.** A row names its writer in `updatedBy`; null means the system wrote it (rows from before the column got the writer of the audit entry written within the minute after their last change, once, by a migration). Only a key without a row is credited to the newest audit entry naming it.

## Tests

`service.test.ts`, `cached-flags.test.ts`, `platform-defaults.test.ts`, `__tests__/notification-test-sends.test.ts` and `__tests__/mail-address-boundaries.test.ts` cover reads, rotation, defaults and test sends. `__tests__/unreadable-secret-settings.test.ts` covers a secret that does not open: masked as set, refused by each consumer before anything is sent. `runtime.test.ts` and `runtime-cache.test.ts` cover numeric resolution and cache refresh. `../command/__tests__/approval-policy-cache-invalidation.test.ts` covers committed writes across bundles. `../__tests__/external-persisted-contracts.test.ts` snapshots both key inventories.

`__tests__/registry.test.ts` checks defaults, bounds, masking and restart metadata. `__tests__/turnstile-writes.test.ts` covers partial writes, races and retry exhaustion. `../system/__tests__/turnstile-preflight.integration.test.ts` takes the same locks on a second PostgreSQL connection during every mocked Cloudflare call for both write paths.
