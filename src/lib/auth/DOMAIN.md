# Authentication and authorization domain (`src/lib/auth`)

Read this before changing login, sessions, credentials, guards, permissions or customer scoping. When you change an invariant, update this file in the same commit.

## What it owns

Proof of identity, the live account behind a request, effective permissions and reusable customer/resource filters. A valid sign-in, permission for an operation and access to a particular row are three separate checks.

| File | Owns |
|---|---|
| `service.ts`, `login-lockout.ts`, `two-factor-challenge.ts`, `two-factor-recovery.ts` | Sign-in, lockout, authenticator and recovery-code verification |
| `session.ts`, `session-revocation-key.ts`, `session-revocation.ts`, `cookie-prefix.ts` | Signed session and pending challenge envelopes, credential binding, sign-out and cookie names |
| `session-use.ts`, `user-sessions.ts`, `user-agent-label.ts`, `request-device.ts` | The account's list of signed-in devices (`user_sessions`): noting a use, listing, signing one or all others out |
| `rbac.ts`, `identity-templates.ts`, `authorization.ts` | Permission identifiers, account roles, customer templates, what an account is and may do (`accountAccess`) and `sessionHasPermission` |
| `api-guard.ts`, `api-session.ts`, `bearer-token.ts`, `bearer-route-policy.ts` | API guard, forced-password gate and scoped API-token authentication |
| `team-scope.ts`, `command-execution-authz.ts`, `execution-actor.ts` | Prisma/SQL scopes and fresh authority for deferred operations |

## Lifecycle

Password proof → pending second factor when required → full signed cookie → live verification on use → expiry or revocation. Switching the selected customer, and the re-mint after a password or two-factor change, preserve the session's original expiration and revocation identity (`sid`): one sign-in stays one device.

## Invariants

1. **The cookie cannot grant privileges.** `verifySessionToken` checks the signature, issuer, audience, expiry and session identifier (a cookie without one is refused: its holder signs in again), rejects pending-2FA envelopes, then checks the live user, revocation, password fingerprint and session epoch. Rebuild roles and effective permissions from current data. Only a current administrator follows the signed customer selection; other users follow their live membership. Every reader of an account (this verification, the owner of a token or job, both logins, the issue of an API token and the permissions page) fetches its rows and asks `accountAccess`: `admin` is the only role key that decides anything, and an archived customer, as a membership or a selection, counts as none.
2. **Spend a challenge once.** `verifyTwoFactorChallenge` consumes a newer TOTP step with a conditional update against the same enabled credential, or atomically removes a matching recovery fingerprint. Session issuance consumes the pending challenge nonce. A valid cryptographic proof alone cannot win a concurrent replay.
3. **Revocation survives reissue.** `revokeSessionToken` serializes with writes on the user row and stores the sign-in revocation key. `bumpUserSessionEpoch` also revokes the account's API tokens in its transaction. Sensitive writes that recheck a session under lock must honor both the credential binding and sign-out.
4. **Use the correct guard.** `withApiRoute` checks rate limits, authentication/permissions, optional expected-customer consistency and request schemas before the handler. Writes carrying an expected draft owner also check the owner and supplied customer against that same authenticated session before reading the body. `permissions` is any-of. `requireAuth` alone needs a browser session. Only the password-change route pairs it with `allowMustChangePassword` to accept forced resets and check CSRF before the write. `requireApiSession` returns 401 for missing/invalid credentials and 403 for a forced password change except the explicit final-code recovery path. Database failures during verification propagate and keep the cookie valid.
5. **Limit bearer authority twice.** Check the path and method in the route as well as at the proxy. Intersect requested permissions with both token scopes and the current owner's permissions. A required `:read` scope cannot authorize a write. Optional scopes cannot substitute for a required grant. The returned session has no roles. Platform-only permissions require the actual `admin` role even with an explicit permission array. A token that exists but is refused (revoked, expired, or its owner disabled) gets the same 401 as any other, and `bearer-token-refusals.ts` records it in the background, over WebDAV too, as `api_token.refused` under the token's customer, at most once per token and hour (a transaction lock on the token across processes); a string that matches no token is never recorded. The MCP endpoint takes every operation as a POST: `authenticateBearerForOperations` keeps the read grants a POST would drop, and each operation must act through `bearerSessionForOperation`, which applies the same required/optional/read rule with the operation's own read-or-write in place of the HTTP method.
6. **Scope the outer query and the deciding write.** `teamWhere` / `rawTeamScope` select the active customer. A non-admin with no customer gets an empty scope. Only an administrator without a selection gets the global scope. Null-owner rows are not shared. Use `activeCustomerTeamWhere` to exclude archived customers and `serverTeamWhere(session, capability)` to honor per-server restrictions. Each server scope has an SQL twin (`rawServerScope`, `rawServerProfileScope`) defined next to it; change both together.
7. **Recheck background work.** `assertRequesterMayExecuteCommand` reloads the account, the command's customer and enabled target with `connect`. An approved request still needs `command:create`; one running without approval needs `command:execute`.
8. **One test for the platform role.** `isGlobalTeamManager` (the `admin` role, never a permission) decides every surface reserved for platform administrators: `requirePlatformAdminPage`, `assertPlatformAdmin`, the AI operations check and system config import and export. A surface is reserved in three places that must agree: `PLATFORM_ONLY_PAGES` for navigation, `CUSTOMER_PERMISSIONS` for what an identity template may grant, and the surface's own check.

9. **A device row is information, never authority.** `verifySessionToken` decides exactly as without `user_sessions`; only after it accepted a cookie does a page or API guard note the use (`seenFrom`), without awaiting it: at most one write per sign-in and five minutes in a process, a compare-and-set on the stored time across processes, at most two writes waiting on the table. A missing row, a failed write or a slow table never refuses, delays or ends a request. The list shows what would still be accepted (not expired, not revoked, minted under the current epoch: every password write advances the epoch, the legacy-hash rewrite at sign-in included), with the device in use always first. Signing one or all others out is `revokeSignIns`, the sign-out's revocation under its row lock, only for the account's own sign-ins (another account's id is not found), and the route then tears down that sign-in's sockets as its own sign-out would. Rows hold no token and no hash of one; an audit record names a device by browser, system and address, never its `sid`. API tokens, pending second-factor tickets and share visitors are never rows. Rows go in the maintenance step that prunes expired revocations, and when their account is gone; the configuration package never carries them.

## Tests

- `__tests__/account-access-readers.integration.test.ts` gives the same accounts to all six readers and expects one answer.
- `__tests__/session.test.ts`, `session-revocation-row-lock.test.ts`, `signout-revocation-and-pending-challenges.test.ts`, `two-factor-replay.test.ts` and `totp-consumption.integration.test.ts` cover identity and replay.
- `__tests__/signed-in-devices.integration.test.ts` and `user-agent-label.test.ts` cover the list of signed-in devices.
- `__tests__/api-guard.test.ts`, `bearer-token.test.ts`, `platform-admin-boundary.test.ts`, `team-scope.test.ts`, `server-scope-sql-parity.integration.test.ts`, `platform-only-surfaces.test.ts`, `archived-resources.integration.test.ts` and `command-execution-authz.test.ts` cover access. `../__tests__/external-persisted-contracts.test.ts` freezes permission keys and login routes.

## Known debt (do not copy)

`sessionHasPermission` still derives defaults from roles when the permissions array is absent. Do not drop an explicit array, including an empty one, when passing a verified session on. `getApiSession` by itself does not enforce the password-change gate.
