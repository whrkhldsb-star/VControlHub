# Server services (`src/lib/server-services`)

The services of one server, for the services page (`/servers/[id]/services`), the assistant (`restart_service`, `list_services`,
`read_service_log`) and the MCP endpoint (`list_services`, `read_service_log`, `change_service`), and the services marked "tell me
when it stops". Public entry `index.ts`; `types.ts`, `watch-types.ts` and `availability.ts` are browser-safe.

## Invariants

1. **Reading is a direct read** (`read.ts`): the list and a service's log run over `runDirectServerCommand` (Agent first, SSH for Linux, Windows by Agent only), never as a command request. Access is `connect` on the server inside the customer's scope (`serverTeamWhere`), and `command:read` for a log, which is the same kind of text as a command's output; a foreign server is `NotFoundError`. 20 s, bounded output, masked log. A server that cannot be read says why in `details.reason` (`disabled`, `agent_required`, `no_login`, `unsupported`, `unreachable`, `timeout`, `failed`); `timeout` is a program that did not end within the 20 s, stopped by SSH or by the Agent (exit 124), never `unreachable`.
2. **Every change is a command** (`actions.ts`): `buildServiceCommand` makes the text on the server and `submitPersonCommand` (command domain) files it, the path of the command box. A person without `command:execute` files it for approval. There is no other way the page runs something.
3. **One builder** (`commands.ts`): Linux `serviceCommand` (systemd only, `.service` units only, sudo unless the login is root, escaped names quoted); Windows one PowerShell line sent through `windowsPowerShellCommand`, which `readTemplateCommand` reads back, so reviewers and the classifier judge the line. A name that cannot be passed safely is a `ValidationError` with a sentence.
4. **Windows restart keeps dependents running**: the dependents that ran before are started again after `Restart-Service -Force`. A stop has no `-Force` and is refused by Windows while a running service depends on it.
5. **The platform's own services are not changed here** (`isPlatformOwnService`; the units of an installation with a prefix of its own are told by the list, `markPlatformHost`, which `actions.ts` asks before it files a change to a unit that may be one): on Windows the Agent ends the command's job object when it stops, so a restart through it leaves it stopped; on Linux the result is lost with the old process. Restarting `sshd` over SSH is safe: the distro units use `KillMode=process`.
6. **What needs attention**: Linux `failed`, and `auto-restart` (or activating after restarts); Windows automatic services stopped with an exit code other than 0 and 1077. Automatic and stopped alone is no fault.

7. **Marks** (`watch-store.ts`, table `server_service_watches`, unique per server and name, deleted with its server by the
   database): who may file commands on the server (`command:create` and `connect` in scope) marks and unmarks; whoever may
   read its list sees them. The customer is the server's, so a server moved keeps its marks. At most 50 per server; the
   platform's own Agent is refused (the offline rule covers it). The config export leaves them out on purpose: they carry
   the newest check's state and a stop's request id, and a restored copy must not start reading those servers by itself.
8. **The check** (`watch-check.ts`, job `services.watch` every `monitoring.serviceWatchIntervalMinutes`) reads only marked
   servers that are enabled and of a live customer, one direct read naming only
   the marked services (`watch-program.ts`: the list's parsers and name checks), no command request, no audit entry. A
   read that could not be made records why (`checkError`) and changes no state. The services page's list read records
   the marks it lists when the read completed (exit 0); a name the list does not show is left to the check. A server
   with a service just seen down is read again a minute later in the same run, so an alert does not wait for the next.
9. **The state machine** (`watch-state.ts`) is the one place that decides: failed, stopped, restarting and gone are not
   running; two reads in a row, at least 45 seconds apart, make a mark down; a service that did not run when it was marked
   rests until it has; a stop from the page or by an agent rests it until it is seen running after that stop (its command
   still open keeps the rest, a rejected or cancelled one ends it). A stop that waits for approval is only noted: the
   service is watched as before, and the first read after the approval begins the rest. A service found down for the
   first time is not news either when a command that only stops it ran here since it was last seen running, whoever filed
   it (`typed-stops.ts`: `systemctl stop`, `Stop-Service`, `net stop`, and looks at the result); a command that does more
   than that is taken for no stop. The alert never reads a server: it asks
   `watchedServiceStatus`, which says unknown for a server with a mark never seen or older than three intervals.
   `alert` and `health` reach marks only through `index.ts`.
10. **Who is told** (`health/service-watch-alerts.ts`, `alert/incident-channels.ts`): one alert per server. A further service
    that stops while it is open opens it again and is told again; the rule's match state keeps which services the alert
    has named (`<server>/<service>`). In-site notices go to the rule's audience and to whoever marked a service that is
    down, as long as they may read the server; its recovery and escalation go to everybody who was told.

11. **An AI reads what the page reads** (`overview.ts`): `overviewServerServices` is `listServerServices` (so it records the
   marks it lists) counted in the page's four lists, which `availability.ts` defines once for the page and for it
   (`inServiceGroup`, `serviceMatchesQuery`); without a list chosen, what needs attention and the marked ones; cut to the
   caller's bound with the number that matched. `readServiceLogLines` is `readServiceLog` cut to its newest lines.
12. **An agent's change is the page's command on the agent's path** (`fileAgentServiceAction`): the same builder and title,
   filed under the verified token's command policy for both MCP and REST. Both take the same optional reason and
   idempotency key. A matching retry returns the original receipt and skips the extra audit and mark updates. A stop
   rests the mark as the page's does. An agent gives a name where a person presses a row, so a stop, a disable and a
   change to a unit that may be the platform's own look the name up in the list first: the platform's own is refused, a
   name the list does not have (an alias) is refused with the way to the exact one, Windows takes a name in any case, and
   stopping or disabling what the platform stands on, on the host it runs on (`platformNeeds`), is filed for a person: the
   page asks its person first, an agent cannot answer for one. A list that cannot be read leaves to a person what it would
   have told apart.

## Tests

`__tests__/service-listing.test.ts` (parsers, attention, actions; Windows rows are real output), `__tests__/service-watch.test.ts`
(watch program and parser on both systems, the state machine, the sentence), `__tests__/service-watch.integration.test.ts`
(the rule a first mark creates, the incident, rest, scope, deletion), the marks route and page tests, `__tests__/service-commands.test.ts` (builder, hostile names, refusals, classification of every command it makes), `src/app/api/servers/[id]/services/__tests__/route.test.ts`. The AI's reads and an agent's change: `src/lib/mcp/__tests__/service-tools.test.ts`,
`service-tools.integration.test.ts` and `src/lib/ai/__tests__/service-read-tools.test.ts`.
