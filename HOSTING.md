# Hosting the bridge — Claude panel on iPhone and iPad

The panel UI already runs on iOS/iPadOS (`build-ios.sh`). What does not exist
there is the brain: the panel talks to the bridge hub, which spawns the real
`claude` CLI — on the Mac, at `127.0.0.1:29170`. On a phone, 127.0.0.1 is the
phone. Making the panel work off-Mac means giving it a hub it can reach.

Everything needed on the extension/bridge side is built in:

- The panel's gear (header) opens **hub settings**: a hub URL and a token,
  stored in extension storage; the background page uses them for every bridge
  call and sends the token as `Authorization: Bearer`.
- The bridge takes `BRIDGE_BIND` / `BRIDGE_PORT` (or a PaaS `PORT`) /
  `BRIDGE_TOKEN`, requires the Bearer token on every request when set
  (constant-time compare), refuses to bind off-loopback without one, and
  serves `GET /health` for the settings pane's reachability check.
- Panel chats carry their page context and attachments IN the request, so a
  remote hub needs no path back into Safari. (The `claude_safari_*` MCP tools
  used by Mac Claude Code sessions remain a local-Mac feature.)

What remains is choosing where the hub runs. Three options, cheapest first. The
provider picker sends each turn to `claude` or `codex`; selecting Codex sends
that turn's page text, attached-tab text and uploaded files to OpenAI through
the hub. Provider credentials stay on the hub, and the bridge token is what
stands between the internet and them, so make it long and random:
`openssl rand -hex 24`. The hub refuses to start with a token under 32
characters.

## Path 0 — your own Mac over a mesh VPN (free, works tonight)

If you already run a mesh VPN with an iOS client (NetBird, Tailscale and
friends all qualify), no cloud is involved at all: the phone joins the mesh and
talks to the Mac's bridge directly. The trade: chats only work while the Mac is
awake.

One limit: the MCP server always calls the hub at `127.0.0.1`, so while the hub
is bound to a mesh IP the `claude_safari_*` tools (from Claude Code on the Mac,
and from panel turns) cannot reach it. Chat still works. The Mac's own panel
also needs the hub URL and token below.

1. On the phone/iPad: install the VPN client, sign into the same account, and
   note the Mac's mesh IP.
2. On the Mac, re-install the agent with the two envs set. `install.sh` copies
   the `BRIDGE_*` settings, `CLAUDE_BIN` and `CODEX_BIN` out of its own
   environment into the plist it renders:

   ```sh
   BRIDGE_BIND=<mesh-ip> BRIDGE_TOKEN=$(openssl rand -hex 24) \
     bash install.sh --bridge-only
   ```

   Use the mesh IP, **not** `0.0.0.0`, which would also answer the LAN. The
   bridge refuses to bind off-loopback without a token. Do not hand-edit
   `~/Library/LaunchAgents/com.ayushsharma.claude-safari-bridge.plist`: every
   `install.sh` run re-renders it and the edits are lost — re-run the command
   above instead.
3. In the panel on each device: gear > Hub URL `http://<mesh-ip>:29170` +
   the token > Save. The status line should read "hub reachable".

Decide `BRIDGE_PANEL_TOOLS` here too. It defaults to `read`, which is what you
want for a hub reachable from more than one device; `all` lets a panel turn
drive the browser, and the prompt of a panel turn contains page text nobody
vetted (see the [security model](docs/REFERENCE.md#security)).

Plain http is acceptable here only because WireGuard already encrypts the mesh
path end to end.

## Path 1 — Heroku (a Basic dyno, about $7/month)

`hosting/deploy-heroku.sh` does the whole thing and is idempotent (re-run it to
ship a bridge change). A Basic dyno is always-on; Eco dynos sleep, and a
sleeping hub is a broken hub. TLS comes with Heroku's own app domain.

The GitHub Student Developer Pack has carried a Heroku credit (read from the
pack's public catalog on 2026-09-01: "a credit of $13 USD per month for 24
months"), which covers a Basic dyno outright. Claim state is per account —
check what your signed-in pack page actually shows.

1. Once: `heroku login`. **If it fails with "IP address mismatch"** — as it
   does behind a mesh VPN or a proxy — the CLI and the browser are leaving by
   different routes, and no amount of retrying fixes it: the callback is bound
   to the CLI's outbound IP. Use a dashboard API token instead (Account
   Settings > Applications > Create authorization) written into `~/.netrc` for
   `api.heroku.com` and `git.heroku.com`. No IP binding, no timeout.
2. `claude setup-token` on the Mac. **Read the token from a WIDE terminal**:
   captured through a default-width pty the value wraps mid-string and a
   truncated copy fails as "401 OAuth access token is invalid" — which reads
   like a rejected token rather than a mangled one.
3. Hand the token to the script without typing it on a command line, which
   `ps` and the shell history would keep:

   ```sh
   read -rs CLAUDE_CODE_OAUTH_TOKEN && export CLAUDE_CODE_OAUTH_TOKEN
   bash hosting/deploy-heroku.sh
   ```

   The script creates the app (name remembered in
   `~/.config/claude-bridge/app`), mints and PRESERVES `BRIDGE_TOKEN` across
   deploys, pushes the hub, pins the Basic dyno, and verifies `/health` over
   TLS. It does not print the token: read it with
   `heroku config:get BRIDGE_TOKEN -a <app>`, or pass `--print-token`.
   It installs the versions locked in `hosting/heroku/package-lock.json`.
4. In Dashboard > app > Settings > Config Vars, add `CODEX_API_KEY`. The key is
   captured when the bridge starts, removed from its ambient environment and
   passed only to a selected Codex turn. API-key auth is the supported default
   for non-interactive Codex automation; do not copy `~/.codex/auth.json` to a
   public PaaS.
   The deploy script also sets `BRIDGE_CODEX_REQUIRE_API_KEY=1`, so the panel
   does not offer Codex until that credential exists.
5. Panel gear > Hub URL (the `https://...` URL the deploy script printed) +
   the token.

### A hub for the app alone

A native companion app can run statement and card-terms extraction jobs,
shopping-price refreshes, loan-rate checks and job searches on a hub. If that
is all the hub is for, deploy it app-only:

```sh
read -rs CLAUDE_CODE_OAUTH_TOKEN && export CLAUDE_CODE_OAUTH_TOKEN
BRIDGE_APP_TIME_ZONE=<your zone, such as Europe/Lisbon> \
BRIDGE_APP_FETCH_DOMAINS=<host>,<host> \
  bash hosting/deploy-heroku.sh --app-only <app>
heroku config:get BRIDGE_APP_TOKEN -a <app>   # read it out for the app
```

The script mints `BRIDGE_APP_TOKEN` when the app has none and sets
`BRIDGE_APP_ONLY=1`: every route but `/app/*` and `/health` answers 404, so
there is no browser bridge, no chat panel, no Codex and no `BRIDGE_TOKEN`.
Later runs keep the mode, the token and every value they are not given. To go
back to a full hub, unset `BRIDGE_APP_ONLY` and run the script without the
flag. Codex needs the full hub.

On a hub that also serves the panel, add `BRIDGE_APP_TOKEN` in Dashboard > app
> Settings > Config Vars (32 characters or more, from
`openssl rand -hex 24`), then run the script with the values below in its
environment.

The script sets these vars from its environment, `BRIDGE_APP_TIME_ZONE` among
them: it will not deploy a hub with an app token and no zone.
`BRIDGE_APP_FETCH_DOMAINS` lists the hosts that terms jobs may fetch from,
exactly as each host appears in the URLs; unset, terms jobs are refused. The app token opens `/app/*` and
nothing else (with PDF builds off, see below), so give it to the app and never to the panel.
`BRIDGE_APP_RATE_DOMAINS` lists the hosts a rate check may read (the
central bank's and the lender's; unset, rate checks are refused),
`BRIDGE_APP_JOB_DOMAINS` lists the job sites a job search may read and link to
(a recommended value is in [docs/APP-JOBS.md](docs/APP-JOBS.md#job-sources);
unset, job searches are refused),
`BRIDGE_APP_SHOP_DOMAINS` lists the retail sites a shopping job may
read (see [docs/APP-JOBS.md](docs/APP-JOBS.md); unset, shopping jobs fetch
nothing and every price they return is marked unverified). Résumé PDF builds
are off unless `BRIDGE_APP_TEX=1`, and then build only a preamble and commands
you approved with `node hosting/tex-approve.mjs`; turning them on puts every
secret on the hub within reach of a leaked app token if a bypass is found (see
[docs/APP-JOBS.md](docs/APP-JOBS.md#pdf-builds)). `BRIDGE_APP_JOBS_PER_HOUR`
and `BRIDGE_APP_JOBS_PER_DAY` cap model runs (60 and 200; `0` for no cap), and
`BRIDGE_APP_TIME_ZONE` (default `UTC`) is your time zone, used where a
request carries no date of its own. Set by hand,
`BRIDGE_APP_SAFARI_FALLBACK=1` lets a terms job read a page the hub
could not fetch through a background tab of the owner's Safari (off by
default, because it gives the app token a capped reach into the browser; an
app-only hub has no browser to reach). With app jobs on, the hub checks at
startup that the CLI flags its jobs use are there, and `GET /app/health` shows
the CLI version and the result. For routes, limits, token rotation and privacy
rules, see [docs/APP-JOBS.md](docs/APP-JOBS.md).

**Optional: Eider install manifest.** iOS 27.3 refuses an itms-services
manifest that the iPhone serves itself ("The manifest URL isn't external",
measured 2026-11-28 for `https://127.0.0.1` and for the phone's Wi-Fi IP), but
installs from a manifest served by another host whose IPA URL points back at
the phone. The hub can be that host:

Add `EIDER_MANIFEST_SECRET` in Dashboard > app > Settings > Config Vars, with
a value from `openssl rand -hex 16` (`heroku config:set` would leave it in the
process list and the shell history). An app-only hub does not serve this route.

Then `GET /eider/manifest/<secret>.plist?bundle=<id>&version=<v>&title=<t>&url=<ipa url>`
returns the standard manifest as `text/xml`. It is the hub's one public route:
iOS's appstored fetches it with no credentials, so there is no Bearer token,
only the path secret, compared in constant time. A wrong or missing secret is
a 404. Every value is validated (400 otherwise): `bundle` matches
`^[A-Za-z0-9.-]{1,255}$`; `version` and `title` are 1-200 printable
characters, URL-encoded (`+` reads as a space); and `url` must be
`https://<IPv4>:<port>/<32 lowercase hex>/app.ipa` with the address in 10/8,
172.16/12, 192.168/16, 100.64/10 or 127/8. That last rule means the manifest
can only point at an IPA the phone serves itself, never at an internet IPA.
The hub logs only the bundle id. Heroku's router log still records each
request path with its query, secret included, so treat `heroku logs` like the
secret. The secret must be 32-128 lowercase hex characters, or the hub refuses
to start. Unset, the route does not exist. To rotate the secret, set a new
value, which restarts the dyno.

For this fleet, use the same Heroku URL and token on macOS, iPhone and iPad so
the provider behavior is consistent. Everyone else can still leave the URL
empty for the local Mac bridge, use the mesh route above, or deploy this hub to
their own Heroku app or VM.

One trap the script already handles, which cost a stray app on a first run: the
Heroku CLI writes a git credential helper into the global git config, and if
that file is read-only (a managed dotfile, a store symlink) the command fails
*after* creating the app — so the script redirects `GIT_CONFIG_GLOBAL` to a
throwaway file and persists the app name BEFORE creating it, making a re-run
resume rather than roll a new name.

Caveats named honestly: a dyno restarts daily (chats are stateless per turn, so
this only drops an in-flight turn); `--resume` continuity depends on the dyno's
ephemeral disk, so multi-turn memory survives within a dyno day, not across
restarts.

Actions on the phone's tabs (click, fill, navigate, read, screenshot) go
through the same hub: the panel's `claude -p` loads the bridge as its only MCP
server, and that MCP child posts each tool call back to the hub, which hands it
to the phone's extension over the long-poll. (Until 2026-09-02 the child sent
no Bearer token on those posts, so on a token-gated hub every tool call was a
401 while the chat itself worked; the fix is in the bridge.) The extension must
be polling for a call to land — on iOS that means Safari in the foreground with
the panel open.

## Path 2 — a VM

For a persistent disk (stable `--resume` history) run the hub on a small Ubuntu
VM: `hosting/setup-bridge-server.sh` is the one-shot — installs Node 24 and the
Claude CLI version locked in `hosting/vps/package-lock.json`, writes a systemd
unit with the envs, and fronts it with Caddy for automatic TLS on a domain you
point at the VM. Node and Caddy come from their apt repositories unpinned, and
Node is installed only when the VM has none.

## Staying inside a prepaid credit

A Heroku credit is spent silently: once the month's allowance or the credit
itself is used up, the card on the account is charged, and Heroku has no
spending limit of its own for dynos. `hosting/credit-guard.mjs` scales every
process type of every app to 0 before that happens.

```sh
read -rs HEROKU_GUARD_TOKEN && export HEROKU_GUARD_TOKEN
node hosting/credit-guard.mjs --dry-run   # report only
```

It stops when no unexpired credit has a balance; the open month's bill already
charges the card; what is left of the month's allowance, or of the balance, is
less than the running dynos cost in the margin; or the credit ends within the
margin. The margin covers Heroku's usage figure, which is refreshed about
nightly.

| Setting | Default | Meaning |
| --- | --- | --- |
| `CREDIT_MONTHLY_CENTS` | `1300` | what the offer lets you use per calendar month |
| `CREDIT_MARGIN_HOURS` | `48` | how far behind the usage figure may be |
| `CREDIT_TITLE_MATCH` | empty | if set, only credits whose title contains it count (any case) |

Run it on a schedule from somewhere other than the hub:
`hosting/credit-guard.workflow.example.yml` is a GitHub Actions workflow for a
private repository.

| Exit | Meaning |
| --- | --- |
| 0 | nothing to stop |
| 2 | STOP: every dyno is at 0 (in a dry run: would be stopped). Repeats while the reason holds, so the run keeps failing and you are told |
| 3 | STOP, but something may still cost: a scale-down failed or could not be confirmed, or add-ons remain |
| 4 | a setting or the data could not be read or trusted; nothing was changed |
| 5 | no token, or Heroku refused it |

After a stop, find out why, then restart with
`heroku ps:scale web=1 -a <app>`. The guard does not restart anything, and will
stop it again while the reason holds.

What it cannot do:

- **Cost or remove add-ons.** They are listed as not counted and keep costing
  after a stop.
- **See the last day.** Usage lags by up to about a day; a longer lag, or a
  schedule that stops running, needs a longer margin or your own look.
- **Price every dyno.** It knows Eco, Basic, Standard-1X and Standard-2X (prices
  taken 2026-12-27). Any other size is costed as Standard-2X, which is far
  under the real price of a Performance dyno: raise `CREDIT_MARGIN_HOURS`, or
  do not rely on it there. Eco's flat fee is not counted.
- **Stop one-off dynos** (`heroku run`), which are not part of a formation.
- **Tell your apps from shared ones.** It stops every app the token can scale,
  including apps you only collaborate on or reach through a team.

**Treat the guard's token as full control of your account.** A narrower one
does not work: on 2026-12-27 Heroku answered 403 on `GET /account/credits` to
tokens scoped `read,write` and `read-protected,write-protected`. The guard
needs an account-wide token (scope `global`), which can also read every app's
config vars, the hub's tokens among them, and change anything on the account.

Make one that is separate from your login and can be revoked on its own:

```sh
heroku authorizations:create --description "credit guard"
```

Store it only in the scheduler's encrypted secret store, never on the hub or in
a file in a repository, and never pass it as an argument. To revoke it, find its
id with `heroku authorizations` and run `heroku authorizations:revoke <id>`.

## Security model, restated for the exposed case

- No token, no service: the bridge exits rather than listen off-loopback
  unauthenticated, and 401s every request without the exact Bearer token. The
  exceptions are the optional Eider manifest route above and `GET /health` on an
  app-only hub, which listens with `BRIDGE_APP_TOKEN` alone.
- TLS comes from the fronting layer (Heroku router, Caddy); the hub itself
  stays plain HTTP behind it.
- Rotation is two edits: new token on the server env, new token in each
  panel's gear settings.
- The hub's blast radius is "run claude as the server's account" — keep the
  server single-purpose and the token out of chat logs.
