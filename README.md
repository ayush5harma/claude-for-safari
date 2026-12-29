# Claude for Safari

**Chat with Claude about your tabs. Let your local AI agent work in Safari.**

A Safari Web Extension for macOS, iPhone and iPad with an in-page chat panel,
and a Node.js bridge (no npm dependencies) that gives Claude Code tools for the
tabs in your own Safari profiles. Codex is an optional second chat provider.

Independent community project; not affiliated with Anthropic, Apple or OpenAI.
It can read and act on sites you are signed in to, so read
[Before you enable it](#before-you-enable-it) first.

The extension polls a local hub on `127.0.0.1:29170`. Claude Code reaches the
hub through a stdio MCP server; panel messages run the `claude` or `codex` CLI.

![Chat panel beside a sample web page](docs/images/chat-panel.png)

*The real panel with [sample data](docs/images/README.md).*

## What it does

- **Chat panel** from the toolbar button: ask about the current page, add other
  tabs with `@`, attach images or video, reopen earlier chats, pick a model.
- **Agent tools** over MCP, listed below.
- **Per-site Chrome user agent** for sites that refuse Safari. It has a short
  built-in list (including Slack's web app); edit or empty it in the extension's
  [Settings](docs/images/settings.png). Safari's rendering engine is unchanged.
- **`claude-tab`** sends the current tab's text to a new Claude session from the
  terminal, without the extension.
- **App jobs** (optional, off unless `BRIDGE_APP_TOKEN` is set): the hub runs
  typed jobs for a native companion app, which is not part of this repository,
  under a token of its own. See [App jobs](docs/APP-JOBS.md).

## Requirements

- macOS 14 or newer (developed on macOS 26 and 27; older releases are untested).
- Full Xcode, opened once. The Command Line Tools are not enough.
- Node.js 20 or newer, and the `claude` CLI installed and signed in.
- Optional: an Apple signing certificate (without one, Safari needs
  **Develop > Allow Unsigned Extensions** again after every restart), FFmpeg for
  video keyframes, and the Codex CLI.
- iPhone and iPad: `bash build-ios.sh`, an Apple Development identity, and a
  [hub the device can reach](HOSTING.md).

## Install

```sh
git clone https://github.com/ayush5harma/claude-for-safari.git
cd claude-for-safari
bash install.sh
```

This builds the app into `/Applications`, loads a LaunchAgent that runs the hub
from this folder (moving or deleting it breaks the agent), and links
`claude-tab` into `~/.local/bin`. If `claude` is not at `~/.local/bin/claude`,
run `CLAUDE_BIN="$(command -v claude)" bash install.sh`: launchd does not see
your shell's `PATH`. Each run rewrites the agent, so pass `BRIDGE_*` and
`*_BIN` variables every time.

1. Quit Safari completely and reopen it.
2. In **Safari > Settings > Extensions**, enable **Claude for Safari** and grant
   website access. Repeat for each profile you want to use.
3. Click the toolbar button. `curl http://127.0.0.1:29170/health` checks the hub.

## Use from Claude Code

```sh
claude mcp add --scope user claude-safari -- node "$PWD/bridge/claude-safari-bridge.js"
```

Without `--scope user` the server is available only in the current folder.

| Tool | What it does |
| --- | --- |
| `claude_safari_tabs` | List open tabs with ids, titles, URLs and profile names |
| `claude_safari_read` | Read a tab's text, selection, links and frames |
| `claude_safari_click` | Click by CSS selector or visible text |
| `claude_safari_fill` | Fill an input, textarea or rich-text field |
| `claude_safari_navigate` | Send a tab to a URL, or open a background tab |
| `claude_safari_eval` | Run JavaScript against the page's DOM |
| `claude_safari_upload` | Put files on a file input (10 files, 24 MB per call) |
| `claude_safari_screenshot` | Capture the visible part of a tab |

See the [reference](docs/REFERENCE.md#the-claude-safari-mcp-bridge) for arguments.

**Codex in the panel:** `BRIDGE_CODEX_PANEL=1 bash install.sh --bridge-only`
adds a Claude/Codex picker when the hub finds the CLI (set `CODEX_BIN` if it is
not at `~/.local/bin/codex`). Codex turns get page, tab and file context but no
Safari tools. Their read-only sandbox can still read any file your account can.

## Before you enable it

- **Access.** On the sites you grant, the extension can read pages as you see
  them signed in, click, fill, upload, navigate and run JavaScript.
- **No password by default.** The hub listens only on `127.0.0.1`. Its checks
  stop web pages from calling tools, but any program on the Mac, under any user
  account, can drive your tabs and start chats on your CLI login. To require a
  token, `export BRIDGE_TOKEN="$(openssl rand -hex 24)"`, run
  `bash install.sh --bridge-only`, register the MCP server again with
  `-e BRIDGE_TOKEN="$BRIDGE_TOKEN"` before `--` (`claude mcp remove` it first),
  and enter the token in the panel's settings.
- **Prompt injection.** Page text is untrusted. Panel turns pre-approve only
  `tabs`, `read` and `screenshot` (`BRIDGE_PANEL_TOOLS=all` allows every tool),
  and those still reach any open tab. Your own `~/.claude` allow rules, hooks and
  permission mode also apply to panel turns. MCP sessions get every tool under
  that client's approval settings. Treat replies and their links as untrusted.
- **Typing.** The panel is drawn inside the web page, so that page's scripts can
  observe what you type into it.
- **What leaves your Mac.** The first message of a chat sends the current page's
  address, title and text to the provider, with any attached tabs and files;
  agent tool results go to that agent's provider. Voice input uses Safari's
  speech recognition, which may use Apple's servers. The code has no analytics.

Details are in [SECURITY.md](SECURITY.md) and the
[security reference](docs/REFERENCE.md#security).

## Files, ports and uninstall

The hub uses port `29170` (`BRIDGE_PORT`). Installation adds
`/Applications/Claude for Safari.app`,
`~/Library/LaunchAgents/com.ayushsharma.claude-safari-bridge.plist` and the
`claude-tab` link. Attachments and logs go to `~/.cache/claude-safari`; chats and
panel settings stay in extension storage.

```sh
bash install.sh --uninstall
claude mcp remove claude-safari
rm -rf ~/.cache/claude-safari
pkill -f 'claude-safari-bridge.js --serve'   # a hub an MCP session started
```

## Documentation

[Reference](docs/REFERENCE.md) (signing, iOS, build inputs,
[troubleshooting](docs/REFERENCE.md#troubleshooting)) ·
[Architecture](docs/ARCHITECTURE.md) · [Remote hosting](HOSTING.md) ·
[App jobs](docs/APP-JOBS.md) ·
[Apple Safari MCP comparison, September 2026](SAFARI-MCP-EVALUATION.md) ·
[Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) ·
[Security reports](SECURITY.md)

## License

[MIT](LICENSE). The Claude name and the spark artwork in `extension/images`
belong to Anthropic and are not covered by this license.
