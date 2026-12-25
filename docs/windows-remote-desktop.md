# Windows remote desktop gateway

Windows nodes use RDP, not SSH. The browser connects through the application's authenticated `/rdp` WebSocket endpoint. Windows credentials remain encrypted on the server. Text clipboard sync is enabled by default (`RDP_ENABLE_CLIPBOARD=false` to disable); drive sharing and printing stay disabled, and remote audio is opt-in via `RDP_AUDIO_ENABLED=true`. Frequently changing regions can be sent as WebP instead of JPEG (fewer bytes, more hub CPU): Settings → runtime → "Remote desktop frames as WebP", or `RDP_WEBP_IMAGES=true` while that setting is empty.

## Gateway

Run a pinned guacd image on the application host. Never publish guacd on a public interface: it has no application authentication.

```sh
docker run -d --name vcontrolhub-guacd --restart unless-stopped \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --memory 512m --cpus 2 -p 127.0.0.1:4822:4822 \
  guacamole/guacd@sha256:8974eaa9ba32f713daf311e7cc8cd7e4cdfba1edea39eed75524e78ef4b08f4f
```

Enable `RDP_ENABLED=true` in both the application and SSH WebSocket service environments. Ensure the allowed WebSocket origins include the public application origin. Apply the Prisma migration with the normal deployment process before enabling Windows node creation.

Route `/rdp` to the existing WebSocket service (normally 127.0.0.1:3001), preserving cookies, Origin and the WebSocket upgrade. The bundled Caddy and Apache templates (`deploy/Caddyfile.example`, `deploy/apache-next-proxy.example.conf`) already do, so installs and upgrades that render them need nothing more. A hand-written Caddy configuration needs the rule alongside the existing `/ssh` rule:

```caddyfile
reverse_proxy /rdp 127.0.0.1:3001
```

Do not route `/rdp` directly to guacd. The application bridge verifies the authenticated session, node/team access and single-use ticket before opening a gateway connection.

### Certificate pinning

A Windows node may store a SHA-256 fingerprint of its RDP certificate. Stock guacd does **not** enforce the `cert-fingerprints` parameter, so the gateway refuses to connect a pinned node unless the deployment attests to a guacd build that does, with `RDP_EXCLUSIVE_PIN_GATEWAY=true` in the SSH WebSocket service environment. Without that flag the node form rejects a fingerprint at save time; existing pinned nodes fail to connect with an explanatory error instead of connecting unverified. Never set the flag for stock guacd.

## Session lifetime

guacd disconnects clients that stay silent for roughly 20 seconds, so keep-alive is handled at three layers:

- The browser forwards Guacamole `nop` instructions to guacd (the bridge never swallows them).
- The bridge itself sends `nop` to guacd every 5 seconds once the session is ready, so a background tab with throttled JavaScript timers cannot starve guacd.
- The bridge pings the browser every 5 seconds so an idle desktop never trips the browser-side receive timeout, and the browser reschedules its own keep-alive on that traffic.

Session lifetime is managed by the same runtime settings surface as the SSH timeouts (settings page → runtime):

- `runtime.rdpIdleTimeoutSec` (`RDP_IDLE_TIMEOUT_SEC`): close after this long without keyboard or mouse input (touch gestures count as the mouse). The page's own keep-alive traffic does not count: an open but untouched desktop reaches the limit. `0` — the default — never idles a session out, matching the SSH idle default.
- `runtime.rdpMaxSessionSec` (`RDP_MAX_SESSION_SEC`): absolute per-session cap, `0` = no cap. Set this if a desktop must not stay connected indefinitely.
- When either limit ends a desktop, the page says which one and does **not** reconnect by itself; the user selects Reconnect to open a new session (programs in Windows keep running meanwhile). The gateway sends these as its own statuses (`0x0A01` idle limit, `0x0A02` session time limit), outside the codes Guacamole assigns.
- Independent of both settings, a session with no browser traffic at all for 10 minutes is always treated as a dead transport (crashed browser on a half-open connection) and closed. A page that is still there reconnects after that, as after any dropped connection.

### A dropped browser connection

A browser connection drops far more often than the desktop has a reason to end: a phone locks its screen, the network changes, the page is loaded again, a proxy in between restarts. The bridge then keeps its own connection to guacd for `SSH_WS_DETACH_TTL_MS` (default 10 minutes, `0` = off; the terminals' shells follow the same setting). It lets go of the keys and mouse buttons the browser held, goes on sending `nop`, and answers guacd's frames every 5 seconds only, so guacd draws at its slowest while nobody looks.

A new connection of the same user to the same server **joins that desktop at guacd** (`select` with guacd's connection id) instead of opening one: the picture is there at once, and Windows is not asked for a sign-in, so a slow domain controller or an account that is locked at that moment does not matter. No password is sent for a join. The connection that had the desktop leaves once the new one is in; a second window takes a desktop over the same way. A desktop that is gone, or lets nobody in within 8 seconds, is opened anew. After a change of the server's address, account, password or certificate settings nothing is joined.

A kept desktop counts as one of the user's three and is the first to give its place up. It ends with the sign-in that opened it, when the permission is withdrawn (checked every 30 seconds as before), at the idle and session time limits, and when the gateway stops.

### An account Windows refuses

guacd reports one status (`0x0303`) for a locked, a disabled and an expired account. With an Agent on the server, `GET /api/servers/[id]/windows-account` says which it is: it reads the account (ADSI) and the wrong passwords of the last hour (Security log, events 4625 and 4740) and names the program or address they came from. The page waits for the lock to end and connects again; `POST` files the command that lifts the lock (`command:create`; without `command:execute` it waits for approval). Without an Agent, or for an account of a domain, the page tries again every minute for half an hour: Windows refuses a locked account before it looks at the password, so this counts nothing. A wrong user name or password (`0x0301`) is never tried again by itself.

An account that is locked again and again without anybody mistyping is usually a program on the server itself, or a remote desktop port open to the internet. Microsoft Edge, for one, tries the signed-in account once with an empty password when it starts with a new profile: automation that does so ten times in ten minutes locks the account where the policy is ten attempts. Let it keep one profile folder.

Clipboard sync is text-only (`text/plain`) in both directions; the bridge validates the clipboard stream instructions, bounds each blob, and caps a session at ~1.5 MB of clipboard traffic. File/drive transfer, printing and piping remain blocked.

Sessions also close when authorization is revoked. A slow browser pauses the guacd stream instead of being disconnected; the session is only dropped if the socket buffer exceeds 64 MB. After an unexpected drop of an established session, the browser reconnects after half a second and then ever more rarely for 3 minutes, and at once when the page is looked at again or the network is back; a failed first connection shows the error without retrying.

## Acceptance

- Check `docker inspect vcontrolhub-guacd` and verify only loopback port 4822 is published.
- Verify a real Windows login renders a desktop and accepts keyboard/mouse input through the public HTTPS application.
- With clipboard enabled (default), verify Ctrl+V delivers local text to the remote desktop and a remote copy reaches the local clipboard; verify oversized clipboard payloads are rejected and `file`/`pipe` instructions are still refused.
- Verify wrong credentials and untrusted certificates fail visibly; do not interpret TCP reachability as successful login.
- Prefer trusted RDP certificates; accepting a self-signed certificate is an explicit per-node choice.
- Verify cross-team access, ticket replay and foreign Origin requests are rejected.
- Verify Linux SSH continues working and Windows nodes never enter Linux onboarding.

RDP alone does not provide Windows CPU/memory monitoring or command execution. Those capabilities come from the Windows Agent channel instead — see [Windows Agent 设计](windows-agent.md).
