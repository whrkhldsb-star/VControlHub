# AI assistant domain (`src/lib/ai`)

Read this before changing `src/lib/ai`, `src/app/api/ai` or `src/app/ai`. When you change an invariant, update this file in the same commit.

## What it owns

The chat assistant: provider configuration and requests, the streamed chat turn with its tool rounds, and **hosted actions**. A hosted action (Prisma `AiHostedAction`, shown as a card) is an operation the model proposes. It runs through the command or playbook domain after a person confirms it, or automatically when the automation mode allows. `ops/` holds the AI-Ops scan job.

| File | Owns |
|---|---|
| `chat-orchestrator.ts`, `chat-context.ts`, `chat-turn.ts`, `chat-stream-response.ts` | Chat and continuation entry points, mode prompts, turn state and SSE responses |
| `chat-tool-loop.ts`, `chat-tool-execution.ts`, `chat-tool-approval.ts`, `chat-disclosure.ts` | Tool rounds, dispatch, inline execution and live disclosure checks |
| `hosted-service.ts` | Public hosted-action API, tool-call parsing, pending cards and rejection |
| `hosted-proposals.ts`, `hosted-action-mode.ts` | Model and page proposals, frozen review inputs, conversation locks, live mode checks and conditional claims |
| `hosted-approval.ts`, `hosted-auto-execution.ts` | Requester confirmation, reviewer approval and automatic command submission with a locked turn budget |
| `hosted-command-evidence.ts` | Config risk floors, risk reasons and the text-only audit digest |
| `hosted-playbook.ts`, `hosted-automation-approval.ts` | Playbook proposals and locked queueing, confirmed schedules and automation tasks |
| `hosted-safe-actions.ts`, `hosted-service-reads.ts` | Read-only tool execution, output masking and file pages; `list_services` and `read_service_log` through the services page's own reads (`server-services`), never a command of their own |
| `hosted-tools.ts`, `hosted-platform-tools.ts` | The tool definitions, one per tool: what the model is offered and a call is checked against, and what the tool may do (its permissions in the order they are checked, its target, Windows, the grant that shows its result, any customer); the platform-record tools (backups, playbooks, traffic, schedules, templates, automations) in their own list, spread in place. `tool-capabilities.test.ts` pins what every tool may do |
| `hosted-artifacts.ts` | Card persistence, reconciliation and interrupted-action recovery |
| `hosted-command-builder.ts` | Tool call → shell command, including the embedded config probe and write programs |
| `hosted-config-change.ts`, `config-write-policy.ts` | `modify_config` / `patch_config` preview, masked diff, secret-line change detection, explicit-ack rule |
| `hosted-endpoint.ts`, `hosted-command-review.ts` | Frozen endpoint fingerprints, command content, edits and transactional hand-off |
| `hosted-outcome.ts`, `hosted-command-outcome.ts` | Copies a `CommandRequest` result onto the card and its tool message; `persistHostedToolOutcome` writes a card's outcome reply |
| `command-outcomes.ts` | Public handler for completed commands and catch-up after an interruption. `../composition/command-outcomes.ts` registers it at startup without loading the provider or chat services. |
| `hosted-disclosure.ts` | Who may see an action's output; the source record of each reply |
| `execution-mode.ts`, `execution-mode-rules.ts`, `execution-mode-limits.ts`, `turn-budget.ts`, `hosted-policy.ts` | Automation modes and ceilings (the rules and limits in two browser-safe modules the page imports too), the auto-run decision, per-turn budgets, per-customer/tag policy |
| `service-runtime.ts`, `model-policy.ts`, `provider-http.ts`, `chat-stream.ts`, `chat-generation.ts`, `chat-messages.ts` | Provider requests, SSE parsing, the generation lease and the writes that claim it (a question, a continuation) |
| `chat-message-payload.ts` | History replayed to the provider and tool-call redaction |
| `service-crud.ts`, `schema.ts` | Provider and conversation CRUD; zod request schemas. `service.ts` names the public exports for server callers |

## Hosted-action lifecycle

- **Statuses:** `PENDING_APPROVAL → APPROVED → EXECUTING → COMPLETED | FAILED`, or `REJECTED` / `CANCELLED`. Read-only tools are created `APPROVED` and run at once.
- **Modes:** `PLAN_ONLY < ASSISTED < AUTO < FULL_AUTO` (`MODE_RANK`). The effective mode is the lowest of the conversation's mode, the `aiMaxAutomationMode` ceiling, the user's permissions, the API-token cap (`ASSISTED`), Full-auto expiry (a missing or invalid expiry counts as expired), and the strictest customer/tag override across the targets.
- **Kinds:** a tool definition says how a call is treated (`kind`): a `read` runs at once; a `change` (`execute_command`, `restart_service`, `modify_config` / `patch_config`, `deploy_docker`) is a command request the mode may run by itself; `always_confirm` (`create_automation_task`, `manage_cron`, `run_playbook`) shows a card whatever the mode; `page_only` (`rollback_config`) is proposed by the page and never run by itself.
- **Hand-off:** `createCommandRequest(..., { origin: "AI_CHAT", recordEndpointReceipts: true })` with idempotency key `ai-hosted-action:<actionId>` (`ai-automation:<actionId>` for an automation card). The card is linked to the request (`commandRequestId`) in the transaction that files it, and the result comes back through `projectCommandOutcomeToHostedAction`, which finds the card only by that link. The request title names the action and how it was released, never a target: request lists, notifications and audit details show it to readers who may not see every target.

## Invariants

Each answer owns a unique, instance-stamped token on its question. The web process renews the 90-second lease every 30 seconds through provider setup, streaming and tool execution. PostgreSQL supplies the clock. A new replica clears only expired leases and the next claim can recover one even if there was no restart. An old heartbeat, write or completion cannot take over a later continuation. Tokens and deadlines stay out of the page DTO.

1. **What runs is what was reviewed.**
   - *Endpoints:* the proposal freezes one fingerprint per ordered target (host, port, login, connection type, key, management mode, Agent token, OS, customer, pinned host key). Every path that turns a card into a command request calls `assertFrozenHostedEndpoints(tx, …)` inside `createCommandRequest`'s transaction. It re-reads the `servers` rows `FOR SHARE` and refuses on any change. Cards without fingerprints are refused (fail closed).
   - *Playbooks:* a `run_playbook` card carries `definitionSha256` and `riskInputsSha256`. Execution takes the `playbook-lifecycle` advisory lock and the playbook row `FOR SHARE`. `queuePlaybookRunWithClient` (`src/lib/playbook/run-queue.ts`) then recomputes the digest and throws `ConflictError` on a mismatch, and `lockReviewedPlaybookRisk` re-checks the risk inputs.
   - *Schedules:* a `manage_cron` resume compares `taskRevisionSha256` under the task row's `FOR UPDATE` (`hosted-cron.ts`).
   - *Commands:* `execute_command` stores `params.reviewedCommand` at proposal. The versioned SHA-256 covers exact shell text, ordered target ids, customer, requester, effective canary/concurrency/stop settings and execution timeout. Confirmation, approval and automatic execution verify the original and claim its exact params and target list. A missing digest (including an older pending card) or mismatch requires a new proposal; never generate evidence from an unverified card. It is refused with `PRECONDITION_FAILED`, on which the page offers the recheck of an expired card.
   - Only the requester can explicitly submit `editedCommand` with confirmation. Verify the original first, then store `originalCommand`, the edited text, new digest and reclassified risk in the same claim. In the command transaction link only that unchanged claim and verify the persisted request. The receipt in `CommandRequest.policyEvidence` survives clearing the conversation. The queue and rollout reservations recompute it under lock (`../command/reviewed-content.ts`). The text-only `commandDigest` used for audit cannot authorize dispatch.
2. **Decisions are compare-and-swap.** A card moves only through `updateMany({ where: { id, status: "PENDING_APPROVAL", ...scope } })` inside `withHostedActionMode`, which holds the conversation row `FOR SHARE` and re-reads the live mode. If no row was updated, someone else decided: stop.
3. **Risk is re-classified from the final command** at proposal, confirmation and approval, and again by the command domain in `createCommandRequest`. The card and history show the command classification (`params.commandRisk`) and, when automatic execution uses a higher level, its reason: the tool's own minimum (`riskLevel`, also in the approval frame) or, above it, a protected file. Authorization uses the independently recomputed `effectiveRisk`. Critical or protected changes need `acknowledgeCritical`.
   - The stream, the page and confirmation ask `inlineCommandDecision` whether the requester can run a command immediately. The page uses the stream's answer for the original proposal and its account snapshot for restored or edited cards. Confirmation reads the targets' current policy and checks the acknowledgement.
4. **Auto-run is decided twice, on fresh policy.** Every committing path reads policy with `fresh: true`. Inside the command transaction the mode, `decideAiAutoExecution` and the frozen endpoints are checked again, and the command domain skips approval only when the AI ceiling and the risk allow it. The per-turn budget (20 automatic changes in Auto and in Full auto alike, `MAX_MUTATING_STEPS_PER_TURN`) is counted in the database, and an unknown count counts as the maximum (`turn-budget.ts`).
5. **Secrets never round-trip through the model.**
   - Config previews (file content and diff) live in `AiHostedAction.params.configPreview`. They go to the page only, never to the provider. Replayed tool-call bodies become `[REDACTED_CONFIG_CONTENT]` (`chat-message-payload.ts`).
   - The probe masks secrets on the host. Content that still holds a redaction placeholder (`[REDACTED]`, `***REDACTED***`, …) is never written: `containsRedactionPlaceholder` refuses it at proposal, when the write command is built, and on both sides of a patch.
   - A change to a secret-bearing line is found from nonce-keyed line digests computed on the host (`detectSecretLineChange`; the hub never holds the secret). Such a change needs explicit acknowledgement and never runs unattended (`config-write-policy.ts`).
   - Writes are compare-and-swap against the reviewed digest (`expectedBeforeSha256`, `patchAfterSha256`).
6. **Disclosure is re-authorized, never remembered.** History replayed to the provider is re-authorized before it is sent, every 5 s while streaming (and retracted on loss), and inside the transaction that persists the reply. An action's output is shown only to viewers with `connect` on every target (`read` for `list_servers` and `query_traffic`; `disclosureCapabilityForAction`). A stream's session can only lose permissions, and plan-only mode is enforced when tools run, not just when they are offered.
   - An answer and its cards take their sources from the assistant message's `disclosure`. A missing or unreadable envelope follows the rules for replies without recorded sources. The page receives neither the envelope nor the question's `generationLease`. It uses the question's `attachments` to reconstruct a draft.
   - A tool reply is bound to its action by its id alone: every writer stores it under the action's id, since a provider call id is not unique. A reply under any other id binds nothing and is withheld, and unless it is a marked error it withholds what follows it. Of a marked error this viewer may see, the page gets only the action the call asked for and the reason (`toolFailure`), shown where its card would be; the content replayed to the provider stays the redaction marker.
   - A manual stop stores a marker with the generation's source dependencies. The page may display its in-memory text only for that same marker while it remains visible to the viewer.
   - The audit evidence chain (`../composition/audit-action.ts`) shows the creator a command's instruction, proposal and receipt only as the conversation would: the card's sources and each earlier tool result in the turn, judged by its own action, must be visible. A card the page proposed (a config rollback) shows no turn.
7. **Tenant scope.** Conversations are scoped to `{ createdBy, teamId: currentTeamId }`, providers to their creator, and decisions to the current customer. Confirming is requester-only.
   - Pending proposals older than `HOSTED_APPROVAL_MAX_HOURS` (24 hours) cannot be approved or confirmed. The claim also checks the cutoff. Rechecking rejects the old action, with a reason that says it expired (or could not be verified) and is being reassessed, and asks for a fresh assessment with manual approval for changes, even in an automatic conversation; the request names the action and its command, never an internal id.
   - An empty pin list means any currently permitted server in this scope. A first pin or a nonempty subset narrows automation immediately. Adding a target to a pinned set, replacing a target or clearing the last pin resets Auto and Full auto to Manual and clears expiry in the same locked write. Judge widening against the stored pins, never the disclosure-filtered list. With a grant the switcher sends the pins it showed, the ones the viewer can read: under the same lock they must equal the stored pins the viewer can still read, or the PATCH gets 409. A stored pin that was deleted, moved or became unreadable is dropped with the grant, so the stored scope is the reviewed one; with no readable pin left that is the unpinned scope the switcher showed.
   - The settings form saves server tools but cannot grant a mode. Disabling tools revokes automation, including expiry. Re-enabling tools alone never revives an old grant. An automatic mode PATCH requires `expectedPinnedServerIds` from the switcher, even for an empty scope.
8. **Unknown outcomes are never retried.** A replayed idempotency key returns the first request. Projection never overwrites a finished card. Recovery retries only the projection, never the external operation. An inline wait that times out reports `RUNNING`, not success.
9. **Audit logs record `commandSha256` and the command's length, never the raw command.**
10. **AI Ops retains completed jobs per type and tenant.** Each `(type, teamId)` has its own history, including a separate `NULL` team bucket for each type. Planning and deletion rank all completions by newest `updatedAt`, then highest ID, keeping 50 for `health.sample` and `traffic.sample` and 200 for other types. Deletion rechecks the ranking and removes only reviewed IDs that are still completed and strictly older than the reviewed cutoff.

`model-policy.ts` owns capability detection and provider request fields. The chat page uses the server’s capabilities when present and the same name-based rules when a model is missing from the list. `provider-http.ts` allows plain HTTP only for listed private hosts.

## Tests

- Behaviour tests: `src/lib/ai/__tests__/` (`execution-mode`, `chat-message-payload`, `openai-request-body`, `anthropic-sampling`, …).
- `hosted-command-review.test.ts` and `../command/__tests__/reviewed-content.test.ts` exercise the proposal through the hand-off, including edits, legacy cards and changed queue inputs.
- Integration tests: `hosted-history.integration.test.ts`, `conversation-team.integration.test.ts`, `ops/__tests__/action-receipts.integration.test.ts`.
- Invariants 1–6: `playbook-and-schedule-proposal-integrity`, `frozen-endpoints-approval-and-budget` and `disclosure-reauthorization` cover digests, fingerprints, replay, budgets and pins; `config-patch-and-read-file-pages` covers the placeholder refusal; `full-auto-limits-and-provider-errors` covers modes (all in `src/lib/ai/__tests__/`).

## Known debt (do not copy)

- Provider model lists can contain just IDs. `model-policy.ts` still needs name-based defaults for capabilities and sampling when no authoritative metadata is available.
