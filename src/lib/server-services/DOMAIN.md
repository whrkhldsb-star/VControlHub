# Server services (`src/lib/server-services`)

The services of one server, for the services page (`/servers/[id]/services`) and the assistant's `restart_service`.
Public entry `index.ts`; `types.ts` and `availability.ts` are browser-safe.

## Invariants

1. **Reading is a direct read** (`read.ts`): the list and a service's log run over `runDirectServerCommand` (Agent first, SSH for Linux, Windows by Agent only), never as a command request. Access is `connect` on the server inside the customer's scope (`serverTeamWhere`), and `command:read` for a log, which is the same kind of text as a command's output; a foreign server is `NotFoundError`. 20 s, bounded output, masked log. A server that cannot be read says why in `details.reason` (`disabled`, `agent_required`, `no_login`, `unsupported`, `unreachable`, `timeout`, `failed`).
2. **Every change is a command** (`actions.ts`): `buildServiceCommand` makes the text on the server and `submitPersonCommand` (command domain) files it, the path of the command box. A person without `command:execute` files it for approval. There is no other way the page runs something.
3. **One builder** (`commands.ts`): Linux `serviceCommand` (systemd only, `.service` units only, sudo unless the login is root, escaped names quoted); Windows one PowerShell line sent through `windowsPowerShellCommand`, which `readTemplateCommand` reads back, so reviewers and the classifier judge the line. A name that cannot be passed safely is a `ValidationError` with a sentence.
4. **Windows restart keeps dependents running**: the dependents that ran before are started again after `Restart-Service -Force`. A stop has no `-Force` and is refused by Windows while a running service depends on it.
5. **The platform's own Agent is not changed here** (`isPlatformOwnService`): on Windows the Agent ends the command's job object when it stops, so a restart through it leaves it stopped; on Linux the result is lost with the old process. Restarting `sshd` over SSH is safe: the distro units use `KillMode=process`.
6. **What needs attention**: Linux `failed`, and `auto-restart` (or activating after restarts); Windows automatic services stopped with an exit code other than 0 and 1077. Automatic and stopped alone is no fault.

## Tests

`__tests__/service-listing.test.ts` (parsers, attention, actions; Windows rows are real output), `__tests__/service-commands.test.ts` (builder, hostile names, refusals, classification of every command it makes), `src/app/api/servers/[id]/services/__tests__/route.test.ts`.
