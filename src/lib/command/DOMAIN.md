# Command domain (`src/lib/command`)

Read this before changing `src/lib/command`, `src/app/api/commands`, `src/app/requests`, or code that creates command requests (AI hosted actions, playbooks, schedules, deployments). When you change an invariant, update this file in the same commit.

## What it owns

Running shell commands on managed servers under change control. A `CommandRequest` holds one command and many `CommandTarget`s. It is classified, approved or rejected (`CommandApproval`), queued as a `command.execution` job, dispatched per target over SSH or the Agent, and settled. `ExecutionLog` is the journal and also stores approval receipts.

| File | Owns |
|---|---|
| `service-requests.ts` | Public request API, scoped list and detail queries, pagination and output tails |
| `request-submission.ts` | Submission scope, target checks, origin selection, internal options and approval preview |
| `request-creation.ts` | Idempotent replay, approval decision, transactional guards, review digest verification and endpoint receipts |
| `request-approval.ts`, `request-cancellation.ts` | Individual and batch review checks, locked approval, rejection, withdrawal and cancellation |
| `request-view.ts`, `request-config-review.ts` | Request DTOs, approval reasons, title redaction and masked config previews |
| `filed-through.ts` | What filed a request for its requester (its origin and the API token of its submission), said after the requester's name by every list of commands, and the origin filter the approval centre and the task centre share |
| `service-execution.ts` | Enqueue, rollout reservation, per-target dispatch, request heartbeat, settlement, audit |
| `service-recovery.ts`, `staged-recovery.ts` | Recovery of stale `RUNNING` requests (archive, conservative fail, or epoch-fenced reconciliation); re-queues stuck `APPROVED` ones |
| `reviewed-content.ts` | Canonical `execute_command` digest and verification against locked request, targets and timeout |
| `execution-queue.ts`, `execution-worker.ts`, `worker.ts` | Job payload and enqueue; job claim loop and lease heartbeat; maintenance sweep |
| `risk-classifier.ts`, `irreversible-rules.ts` (its parts in `deletion-rules.ts`, `data-loss-rules.ts`, `access-rules.ts` and `unread-programs.ts`), `secret-reads.ts`, `change-rules.ts`, `command-text.ts` | Pure risk classifier, the rules that ask a person (`high`, `critical`), what counts as reading a secret, the kinds of ordinary change that only explain a `medium`, and the unquoted text the rules read |
| `powershell-script.ts`, `windows-command-line.ts` | A command whose first line is `#!powershell`: a PowerShell script for Windows servers, stored, judged and shown as it was written and encoded only for the Agent; and why a server would not run the whole of a command |
| `template-command.ts` | How a command made from a template travels (`sh -c` with its values as parameters, an encoded launcher on Windows), and a PowerShell line the platform built (`windowsPowerShellCommand`: a fixed prologue and one line, encoded), written and read back. It is judged by the classifier, and shown to reviewers, as `readTemplateCommand` gives it; the text as sent stays at hand. Only the exact forms are read: anything else is judged as it stands |
| `posix-segment-risk.ts`, `posix-shell.ts`, `windows-read-only.ts`, `windows-powershell-read.ts`, `sensitive-paths.ts`, `glob-match.ts`, `powershell-members.ts` | What counts as a read on each system, shell parsing, the sensitive-path matcher and the member names of a PowerShell program, which name no file |
| `approval-policy.ts`, `approval-policy-settings.ts`, `risk-ack.ts`, `review-scope.ts`, `approval-identity.ts` | Approval policy and overrides, acknowledgement, account permissions and endpoint receipts |
| `inline-approval.ts` | Who may approve their own requests and how a confirmed AI command may run immediately, shared with the browser |
| `cancellation.ts`, `dispatch-evidence.ts`, `policy-evidence.ts`, `visibility.ts` | Cross-process cancel monitor; `targetMayHaveRun`; policy evidence; who may read the command text |
| `live-output.ts`, `platform-notices.ts` | What a running SSH command has printed so far; the executors' own sentences in `stderr` and their translation on display |
| `direct-channel.ts` | The direct execution channel of reads that are no change (the assistant's read tools, the config preview probe, the services page): Agent first, SSH fallback for Linux, Windows by Agent only. Never creates a request |
| `person-submission.ts` | A command a person files from a page (`POST /api/commands`, the services page): the `command:execute` check, `createCommandRequest` and the `command.submit` record |
| `reissue.ts` | Whether a producer that retries on its own may issue a request's operation again (`readCommandReissue`, exported from `@/lib/command`) |
| `run-failures.ts` | The first failed target of each command request a reader may see, its stderr masked and cut to a line (`firstRunFailures`, exported from `@/lib/command`): scheduled task and playbook run lists show it |
| `service.ts` | Barrel of the request and recovery functions |

## Lifecycle

`PENDING_APPROVAL → APPROVED → RUNNING → COMPLETED | FAILED`, plus `REJECTED`, `CANCELLING` and `CANCELLED`. Every transition is an `updateMany` compare-and-swap on the current status.

- **Create** sets `PENDING_APPROVAL` or `APPROVED`. A pending request stores its submission-time reason in `policyEvidence.approvalReason`, after any locked schedule check. Review changes the decision source, never that reason. A request filed with an API token stores that token in `policyEvidence.apiToken` (its id, name, prefix and suffix as they were then); readers show only the name and the prefix…suffix hint the token page shows (`readCommandApiToken`).
- **Review** (`reviewCommandRequest`) sets `APPROVED` or `REJECTED`.
- **Cancel** moves `PENDING_APPROVAL` / `APPROVED` to `CANCELLED`, and `RUNNING` to `CANCELLING`. The call that wins that compare-and-swap writes `cancellationSource` in the same transaction; a losing call writes nothing. A call with a session is a person's and records `OPERATOR`; a trusted caller without one records `OPERATOR` for the person it acts for (a cancelled playbook run) or `TIMEOUT` for its own deadline (a playbook step), never a value from a request body. The journal line written after the commit is for people: nothing decides from it, and a failed write is logged without failing the cancellation, whose audit entry, task centre refresh and outcome report still follow.
- **`APPROVED → RUNNING`** inserts the `command.execution` job in the same transaction. Jobs have `maxAttempts: 1`, so an expired job is never re-claimed; recovery decides what happens instead.
- **The end reaches its submitter** after the commit of a settlement, recovery, rejection or cancellation: `reportCommandOutcome` runs each handler registered in `src/lib/composition/command-outcomes.ts` (AI cards, scheduled runs, deployment runs and rollbacks). A handler may run again for the same request and writes only once. A process can stop in between, so each submitter has one catch-up: `recoverCommandOutcomes` on the maintenance tick, or the scheduler's reconcile pass.
- **Settlement** happens once: by the caller that wins the settle compare-and-swap (`settleCommandRequest`), or by recovery. The request heartbeat covers target execution only and stops before settlement writes the terminal status: a renewal of a settled request matches no row and would report a finished command as lease-lost.

## Invariants

1. **Risk is classified at submission, stored, and can only go up.**
   - The level is the maximum across the targets' operating systems. `low` only reads. `medium` is everything else, a program nobody knows and input that does not parse included: ordinary work asks nobody.
   - `high` and `critical` are kept for what cannot be undone, cuts off the way in, reads a secret or cannot be read beforehand (`irreversible-rules.ts`, `secret-reads.ts`). Naming a secret file is not reading it: `ssh -i`, `--env-file`, `chmod 600 server.key` and a configuration that mentions a key pass, unless the name goes on to another program (`ls … | xargs cat`). The output of a read is kept from the AI model (`hosted-command-outcome.ts`), so a miss here leaks and a false alarm hides ordinary output. A new rule needs one of these four grounds. Add the command to `severe-commands.ts` and its harmless neighbour (one address banned, one old kernel removed) to `everyday-commands.ts`, whose every line stays at `medium` or below. What nobody can judge from the text passes: a local script, a package from a registry, a service that is stopped.
   - The rules read the text without its quotes and skip pipeline stages that only read, so `grep reboot /var/log/syslog` is a read and `bash -c "rm -rf /srv"` is not.
   - A member of a PowerShell value (`$_.Key`, `$cert.Pem`) names no file where the text reaches PowerShell as it stands: the program of `powershell -Command "…"` and a line the platform encoded (`powershell-members.ts`). In a string PowerShell expands, in a word that goes on after the variable and in any other command, `$name.key` stays a file name, and what the scan cannot follow keeps its old answer.
   - A reason is `<level>.<cause>`. Labels are keyed by the cause alone (`riskReasonKey`), because stored requests keep the level of their time.
   - The classifier is a change-control guardrail, not a security boundary. RBAC, customer scope and the live authorization check (invariant 7) are the boundary.
   - At approval the classifier runs again only to decide whether an acknowledgement is required. Dispatch does not re-classify.
2. **Denylisted does not mean blocked.** `denylisted` forces approval only when the effective policy is not `"never"`, and the default `commandApprovalPolicy` is `"never"`. So a submitter holding `command:execute` runs a denylisted command directly. AI `AUTO` / `FULL_AUTO` never auto-run one, and the default AI policy is `high_risk`. Do not build on "denylisted commands cannot run" (`decideCommandApproval`).
3. **Approving a critical, denylisted or protected-config request needs an explicit acknowledgement** (`acknowledgeRisk` / `acknowledgeCritical`). Batch approval leaves such requests out. An outside agent on the MCP endpoint (`filedByAgent`, `src/lib/mcp`) cannot answer for its owner: its commands of high or critical risk wait for a reviewer even where the policy would run them directly; the recorded reason is `risk_acknowledgement`.
4. **Separation of duties.** Neither the requester nor the run's initiator may review the request. The exceptions are a reviewer with `team:manage`, or one with `command:approve` while the platform's self-review setting is `"approvers"` (`maySelfReviewCommands`). The caller (`POST /api/commands/review`, `src/app/api/commands/review/route.ts`) checks `command:approve`; the service trusts it.
   - `aiCommandCapabilities` resolves permissions and the AI chat policy on the server. `inlineCommandDecision` applies `decideCommandApproval` and `maySelfReview` to those capabilities. The requester needs `command:execute` for either immediate path.
5. **Review is scoped to the customer and to every target.** The approval compare-and-swap requires `PENDING_APPROVAL`, the reviewer's customer, and `targets: { every: <reviewer's target scope> }`.
6. **Approval binds endpoints. AI `execute_command` also binds reviewed content.**
   - Approving writes one receipt per target into `ExecutionLog`, with id `approval-v2-<sha256>`. The hash covers the target, host, port, login, pinned host key, management mode, Agent token, customer, OS, connection type and key.
   - Dispatch recomputes the receipt, compares the live server row, and refuses on any change. Both checks run outside a lock. A receipt in a form an earlier release wrote proves nothing: such a request fails as changed.
   - `policyEvidence.reviewedCommand` carries the AI card's SHA-256 and timeout, independent of the conversation's lifetime. Check the request `FOR UPDATE`, every target in dispatch order `FOR SHARE` and the effective timeout (existing setting `FOR SHARE`) on creation, later approval, enqueue including recovery, and rollout reservation. Verify exact text, requester, customer, ordered server ids, rollout flags, concurrency and timeout. An older `execute_command` without evidence cannot run. Keep command text immutable for all origins.
   - Read transport input before releasing the reservation locks. Both Agent and SSH use the verified timeout. Changed content stops new work, including recovery of queued peers; preserve already-dispatched outcomes. A transient database error can roll back enqueue for maintenance retry.
7. **Authorization is re-checked live at dispatch.** `assertRequesterMayExecuteCommand` re-derives the user, their membership in the command's customer and their server scope, and requires `command:execute` when nobody approved. A denial latches `haltReason: "AUTHORIZATION_REVOKED"` and cancels the queued targets.
8. **Dispatch is fenced.**
   - `lockDispatchParent` holds the `command-dispatch` advisory lock and the request row `FOR UPDATE`.
   - Reservations carry the request's `executionEpoch` and worker id; an epoch mismatch throws `LeaseLostError`.
   - A worker that loses its lease touches neither the job nor the request.
9. **An unknown outcome is sticky.**
   - Before SSH opens, the target gets `outcomeUnknown: true` and `sshDispatchedAt`. Only a saved result clears them. Show the marker through `isOutcomeUnknown`: on a target that still runs it only says that the command was sent.
   - A terminal target with an unknown outcome latches `OUTCOME_UNKNOWN` on the request.
   - Never treat it as a clean failure and never retry it automatically. Playbooks map it to the non-retryable `CommandOutcomeUnknownError` / `SideEffectAlreadyDispatchedError`.
10. **Recovery never re-dispatches uncertain work.**
    - It skips requests whose current-epoch job is live, and it loses to a renewed heartbeat. Then it locks the request `FOR UPDATE` and bumps `executionEpoch`.
    - Targets with SSH evidence become `FAILED` with `outcomeUnknown`.
    - Only targets provably never dispatched go back to `APPROVED`, with a fresh-epoch job queued in the same transaction.
11. **Customer scope.**
    - Requests are scoped strictly to the current customer (`teamWhere`), and targets must be in `serverTeamWhere(session, "connect")`.
    - Calling without a `session` means a trusted system caller (worker, playbook, schedule). That uses the stamped `teamId`, or reaches only quarantined null-customer servers.
    - Never call the service without a session from a request handler.
12. **Idempotency and origin.** `idempotencyKey` is unique. Public keys are rewritten to `api:sha256([teamId, requesterId, rawKey])`. Every request records its origin (the column is required), and nobody infers one from the key: an internal producer names it when it files (`createCommandRequest` refuses one that does not), readers take it as stored. Public callers get only the `API` or `USER_UI` origin, so they cannot claim the playbook exemption. Replaying a key with a different command or target set raises a `ConflictError`. A manual scheduled-task run keys its request `scheduled-task:retry:<initiator>:` plus a random suffix, or plus `sha256([teamId, operation])` when the caller names the operation of one confirmation, so that confirmation sent again is the same request.
13. **Policy reads fail closed.** A database error yields `FAIL_CLOSED_APPROVAL_POLICIES`. Create and review read policy with `fresh: true`.
14. **Audit.**
    - Command receipts and execution results store message codes and parameters in `ExecutionLog.summary`. Render the visible journal in the reader's locale before combining it with output. Never interpret a target's stdout or stderr as a system message. The executors add a few fixed sentences to `stderr` ("the connection was closed; the process may still be running"); `platform-notices.ts` lists them and translates exactly those lines on display. Nothing is decided by them.
    - While an SSH command runs, its target's `stdout` and `stderr` hold the last whole lines printed so far (masked, at most every 2.5 s, only while the target is `RUNNING` under the same reservation). The result replaces them; after a crash they stay beside the unknown outcome.
    - The domain writes `command.execute.completed|cancelled|failed`, from the call that won the settle compare-and-swap. The record keeps how the run ended as a code (`ending`, the `requestsPage.log.*` suffix the journal uses) with its numbers, never a sentence: the audit page words it in the reader's language.
    - `command.submit` has one shape (`submission-record.ts`): the risk level, the target servers' names and the command's first 120 characters as a person would have typed it, masked with `maskSecretsOnly`; its severity is WARNING for high and CRITICAL for critical risk. `src/app/api/commands/route.ts` and the agents' endpoint write it for what they file. What a schedule, deployment, playbook or the assistant files is recorded by `createCommandRequest` when it is of high or critical risk, with its `origin`; an ordinary one leaves only the record of its run. The audit log counts high-risk commands by these records, one for each. `command.cancel` comes from `src/app/api/commands/route.ts`; `command.approve` and `command.reject` come from `src/app/api/commands/review/route.ts`. The audit list withholds that start of the command from readers who may not read the body (`redactHiddenCommandTitles`).
    - A failed audit write never fails the operation: the record is written later, or the log says that it is missing (`src/lib/auth/audit-backlog.ts`). `AuditLog` is a plain table with no hash chain: a chain kept in the same database would be rewritten by whoever can rewrite the table, so evidence against the hub's own host has to leave it (the offsite copy of the platform backup); `audit/chain-service.ts` correlates evidence at read time.
15. **One target eligibility, as dispatch sees it.** `target-availability.ts` decides which servers the command picker, request creation, the server inventory and deployments accept. Without a live Agent a target runs over SSH, which dispatch refuses without a stored login and a pinned host key, so such a target is not offered (`ssh-not-ready`, or `agent-offline` for an Agent-managed node whose Agent is not live; `recently-offline` is kept for a fresh offline probe). Whether a stored key holds its private half is still found only at dispatch. A Windows target takes one line of at most 8,100 characters: `windows-command-line.ts` refuses a command with a line break inside it, because `cmd.exe` would run its first line only and report success, and a longer one, which `cmd.exe` refuses. It says so in the preview, when the command is submitted and when a schedule, playbook step or AI proposal saves it. A `#!powershell` script has neither limit; it is refused for a target that is not Windows, and beyond some 3,000 characters for an Agent that does not report `long-powershell`.
16. **Automatic reissue reads one committed fact.** A producer that retries on its own (a playbook step) asks `readCommandReissue` before it issues the same operation as a new request. One read of the status, the cancellation's winner and the targets answers it:
    - it refuses while the request is missing or not terminal, after it completed, when a target is unsettled or has an unknown outcome, when a target completed (partial success), and when the request or a target was rejected;
    - it refuses after an `OPERATOR` cancellation however the request ended, and after any cancellation whose source is null (unknown);
    - only a `TIMEOUT` winner whose targets all ended confirmed and uncompleted, or a clean failure, may be followed by a new request;
    - the migration that added the column set `TIMEOUT` for older cancellations carrying the exact journal line the timeout used to write, so there is no fallback reader. Producers keep their own waiting, step policy and error wording.

## Tests

- `src/lib/command/__tests__/`:
  - integration: `dispatch-transactions`, `execution-authorization`, `recovery-heartbeat`, `cross-process-cancellation`, `cancellation-winner` (two connections racing to cancel, a failure between the commit and the journal line, the migration's conversion);
  - unit: `reviewed-content`, `rolling-canary`, `service-execution`, `service` (customer IDOR, idempotency, approval target scope, self-review), `cancellation`, `approval-policy*`, `risk-classifier`.
- `src/lib/command/execution-worker.test.ts`, `src/app/api/commands/review/__tests__/route.test.ts` (single and batch review), `src/lib/playbook/__tests__/executor-cancel-barrier.test.ts`, `src/lib/playbook/__tests__/command-step-timeout-retry.integration.test.ts` (which cancellations let a playbook step issue its command again).
- The acknowledgement rule: `src/lib/command/__tests__/critical-approval-acknowledgement.test.ts`; receipt forms: `execution-authorization.integration.test.ts`.

## Known debt (do not copy)

- **Files over 500 lines** are capped by `size.oversizedFiles` in `scripts/arch-check-baseline.json` (`npm run arch:check -- --verbose` lists them). `__tests__/service.test.ts` holds over 2,000 lines of tests in one file.
- **Mutual imports** with `ai`, `audit`, `notification`, `scheduled-task`, `server` and `workers`. Command imports `ai/config-write-policy` statically, and `ai/hosted-outcome` / `ai/hosted-service` dynamically, to project results onto AI cards. The target is a registered outcome callback.
- **Locks skipped for mocks.** `lockDispatchParent` and the recovery lock skip silently when `tx.$queryRaw` is missing, to suit test mocks.
