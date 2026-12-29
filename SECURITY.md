# Security

## Reporting a vulnerability

Report suspected vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/ayush5harma/claude-for-safari/security/advisories/new).
Do not post tokens, account credentials, private page content, photographs,
Messages attachments, or unredacted logs in public issues.

Include the affected version or commit, the steps to reproduce with synthetic
data, and the expected impact. Share only the minimum information needed to
understand the issue. There is no guaranteed response time. Only the current
`main` branch is maintained.

## What the software can access

This tool reads and acts on a signed-in browser. The extension requests access
to all websites, tabs, storage, scripting and declarativeNetRequest; Safari's
per-site website access decides where it actually runs. On those sites it can
read rendered pages (in frames too), click, fill and submit, attach files,
navigate, run JavaScript against the DOM, capture what a window shows, and
fetch a URL with the profile's cookies. It asks for no cookie or browsing
history permission, but script running in a page can read what that page's
scripts can, including cookies that are not `HttpOnly`.

The `claude-safari` MCP server also reads local files for
`claude_safari_upload` (limited to the upload roots in the
[reference](docs/REFERENCE.md#the-claude-safari-mcp-bridge)). `claude-tab` reads
Safari tab text through AppleScript.

## Who can call the hub

The hub listens on `127.0.0.1:29170` unless `BRIDGE_BIND` says otherwise, and
refuses another address without `BRIDGE_TOKEN` (an app-only hub,
`BRIDGE_APP_ONLY=1`, needs `BRIDGE_APP_TOKEN` instead).

| Endpoints | Accepted callers | Authentication |
| --- | --- | --- |
| `POST /pull`, `/result`, `/relay`, `/chat` (extension) | No `Origin`, or any `safari-web-extension://` origin | `BRIDGE_TOKEN` if set |
| `POST /call`, `GET /status` (MCP server, scripts) | No `Origin` and no `Sec-Fetch-Site` | `BRIDGE_TOKEN` if set |
| `GET /health` | Any | `BRIDGE_TOKEN` if set |
| `/app/*`, only when `BRIDGE_APP_TOKEN` is set ([app jobs](docs/APP-JOBS.md)) | No `Origin` and no `Sec-Fetch-Site` | `BRIDGE_APP_TOKEN` only |
| `GET /eider/manifest/<secret>.plist`, only when `EIDER_MANIFEST_SECRET` is set ([hosting](HOSTING.md)) | Any | The secret in the path; no Bearer token |

`BRIDGE_APP_TOKEN` opens nothing outside `/app/*`. With `BRIDGE_APP_ONLY=1`
every other route answers 404 except `GET /health`, which then takes no token.

With no `BRIDGE_TOKEN`, every endpoint also refuses a `Host` other than `127.0.0.1`,
`localhost` or `[::1]`, so a web page cannot reach the hub by pointing its own
name at your machine (DNS rebinding).

The header checks keep web pages from calling tools or starting chats. They do
not identify the caller. **With no token, which is the default, any local
program under any user account can read and drive your tabs and run chat turns
on your CLI login.** Set `BRIDGE_TOKEN` on a shared or untrusted machine; the
[README](README.md#before-you-enable-it) shows how. The hub serves plain HTTP,
so a remote hub also needs TLS or an encrypted network
([HOSTING.md](HOSTING.md)).

## Before you enable it

- Grant website access only to the sites you want an agent to reach, and
  consider a separate Safari profile for agent work.
- Treat page text as hostile. It reaches the model and can steer it. Panel
  turns pre-approve only the read tools by default, which still read any open
  tab. Your own Claude Code allow rules and permission mode also apply.
- MCP sessions can use every tool. Whether you are asked first depends on the
  client's settings.
- The panel lives inside the page, so the page's scripts can observe typing and
  pasting. Enter secrets, including the hub token, only on a page you trust.
- Page text, attachments and tool results go to the model provider you use.

More detail: [security reference](docs/REFERENCE.md#security).
