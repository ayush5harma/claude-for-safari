#!/usr/bin/env bash
# Deploy the bridge hub to Heroku — HOSTING.md Path 1 (a Basic dyno is about
# $7/month and never sleeps; Eco dynos sleep, and a sleeping hub is broken).
#
# Idempotent: creates the app on first run (name remembered in
# ~/.config/claude-bridge/app so re-runs redeploy the same app), pushes the
# CURRENT bridge source, asserts config vars without clobbering an existing
# BRIDGE_TOKEN or BRIDGE_APP_TOKEN, and verifies the hub over TLS with its
# token.
#
# Needs: `heroku login` done once (browser), and CLAUDE_CODE_OAUTH_TOKEN —
# from `claude setup-token` on the Mac — either already set on the app or
# passed in the environment of this run. Without it the hub deploys and
# answers /health, but nothing that runs Claude works until it is set.
#
# Usage: deploy-heroku.sh [--app-only] [--print-token] [app-name]
#
#   --app-only     A hub for the phone app and nothing else: every route but
#                  /app/* and /health answers 404 (BRIDGE_APP_ONLY=1), so there
#                  is no browser bridge, chat panel or Codex. Mints
#                  BRIDGE_APP_TOKEN when the app has none. The app keeps the
#                  mode: a later run without the flag stays app-only.
#   --print-token  Print the hub's token at the end. Without it no token is
#                  shown.
#
# Set on the app when this run's environment holds them, else left as they are:
#   CLAUDE_CODE_OAUTH_TOKEN, BRIDGE_APP_TIME_ZONE, BRIDGE_APP_FETCH_DOMAINS,
#   BRIDGE_APP_SHOP_DOMAINS, BRIDGE_APP_RATE_DOMAINS, BRIDGE_APP_JOB_DOMAINS,
#   BRIDGE_APP_JOBS_PER_HOUR, BRIDGE_APP_JOBS_PER_DAY,
#   BRIDGE_APP_TEX (PDF builds, off unless 1: read docs/APP-JOBS.md first),
#   BRIDGE_APP_TEX_PREAMBLES, BRIDGE_APP_TEX_COMMANDS, BRIDGE_APP_COMPILES_PER_HOUR
#
# No token is ever an argument of a command, which other processes can read
# with ps: a new secret goes to Heroku's API on stdin, and curl reads its
# header from a file descriptor.
set -euo pipefail

APP_ONLY=0
PRINT_TOKEN=0
APP_ARG=""
for arg in "$@"; do
  case "$arg" in
    --app-only)    APP_ONLY=1 ;;
    --print-token) PRINT_TOKEN=1 ;;
    -*)            echo "ERROR: unknown option $arg (usage: deploy-heroku.sh [--app-only] [--print-token] [app-name])" >&2; exit 2 ;;
    *)             APP_ARG="$arg" ;;
  esac
done
for name in BRIDGE_APP_JOBS_PER_HOUR BRIDGE_APP_JOBS_PER_DAY BRIDGE_APP_COMPILES_PER_HOUR; do
  case "${!name:-}" in
    *[!0-9]*) echo "ERROR: $name must be a whole number, or 0 for no ceiling" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_SRC="$HERE/../bridge/claude-safari-bridge.js"
# The /app/* jobs live beside the bridge; the bridge requires this file only
# when BRIDGE_APP_TOKEN is set, and fails to start without it then.
APP_JOBS_SRC="$HERE/../bridge/app-jobs.js"
# Likewise the Eider install manifest, required only when EIDER_MANIFEST_SECRET is set.
EIDER_SRC="$HERE/../bridge/eider-manifest.js"
# The résumé jobs: app-jobs.js requires resume-tex.js; tex-setup.js runs at
# build time (package.json, heroku-postbuild) and fetches the TeX engine;
# tex-warm.tex and fonts/ are what a build needs.
TEX_SRC=("$HERE/../bridge/resume-tex.js" "$HERE/../bridge/tex-setup.js" "$HERE/../bridge/tex-warm.tex")
FONTS_SRC="$HERE/../bridge/fonts"
[ -f "$BRIDGE_SRC" ] && [ -f "$APP_JOBS_SRC" ] && [ -f "$EIDER_SRC" ] || { echo "ERROR: bridge source not found" >&2; exit 1; }
for f in "${TEX_SRC[@]}" "$FONTS_SRC"/Carlito-Regular.ttf "$FONTS_SRC"/Caladea-Regular.ttf "$HERE/heroku/package-lock.json"; do
  [ -f "$f" ] || { echo "ERROR: $f not found" >&2; exit 1; }
done
command -v heroku >/dev/null 2>&1 || { echo "ERROR: heroku CLI not installed" >&2; exit 1; }

# The Heroku CLI writes a git credential helper into the GLOBAL git config on
# apps:create. When that file is read-only — a managed dotfile, a symlink into
# a read-only store — the write fails ("could not lock config file") and takes
# the whole command down with it, AFTER the app has already been created,
# which is how a first run left a stray app behind. Point the global config at
# a throwaway file: the helper is unnecessary here (git authenticates from
# ~/.netrc) and the user's real config is never touched.
GIT_CONFIG_GLOBAL="$(mktemp)"; export GIT_CONFIG_GLOBAL
trap 'rm -f "$GIT_CONFIG_GLOBAL"' EXIT
heroku auth:whoami >/dev/null 2>&1 || { echo "ERROR: not logged in — run: heroku login" >&2; exit 1; }

CFG_DIR="$HOME/.config/claude-bridge"
mkdir -p "$CFG_DIR"
if [ -n "$APP_ARG" ]; then
  APP="$APP_ARG"
elif [ -s "$CFG_DIR/app" ]; then
  APP="$(cat "$CFG_DIR/app")"
else
  # App names are a global namespace; a random suffix avoids collisions.
  APP="claude-bridge-$(openssl rand -hex 3)"
fi

# Remember the name BEFORE creating it: if anything downstream fails, a re-run
# must resume on the SAME app rather than rolling a new random name and
# stranding the old one (that is exactly what happened on the first run).
printf '%s\n' "$APP" > "$CFG_DIR/app"
if ! heroku apps:info -a "$APP" >/dev/null 2>&1; then
  echo "creating app $APP"
  # Tolerate a non-zero exit whose only casualty is a side effect (see the
  # GIT_CONFIG_GLOBAL note above); the authority on success is apps:info.
  heroku apps:create "$APP" >/dev/null 2>&1 || true
  heroku apps:info -a "$APP" >/dev/null 2>&1 || { echo "ERROR: could not create $APP" >&2; exit 1; }
fi

# A read that fails must not pass for an unset var: minting over a token the
# devices carry would lock them out.
config_get() {
  heroku config:get "$1" -a "$APP" 2>/dev/null || { echo "ERROR: could not read $1 from $APP; nothing was changed" >&2; return 1; }
}
TOKEN="$(config_get BRIDGE_TOKEN)"
APP_TOKEN="$(config_get BRIDGE_APP_TOKEN)"
ZONE="$(config_get BRIDGE_APP_TIME_ZONE)"
MODE="$(config_get BRIDGE_APP_ONLY)"
if [ "$MODE" = "1" ]; then APP_ONLY=1; fi

# The hub refuses a token under 32 characters. Pushing it over a shorter one
# would take a working hub down, so stop while the old one still runs.
for pair in "BRIDGE_TOKEN:${#TOKEN}" "BRIDGE_APP_TOKEN:${#APP_TOKEN}"; do
  if [ "${pair#*:}" -gt 0 ] && [ "${pair#*:}" -lt 32 ]; then
    echo "ERROR: ${pair%:*} on $APP is shorter than 32 characters, which the hub now refuses." >&2
    echo "  Set a longer one (openssl rand -hex 24) in Dashboard > $APP > Settings > Config Vars," >&2
    echo "  give it to the devices that use it, then run this again. Nothing was changed." >&2
    exit 1
  fi
done
# An app hub set up before the default became UTC dated its jobs in India time.
# Deploying over it without a word would move those dates.
if [ -n "$APP_TOKEN" ] && [ -z "$ZONE" ] && [ -z "${BRIDGE_APP_TIME_ZONE:-}" ]; then
  echo "ERROR: BRIDGE_APP_TIME_ZONE is not set on $APP. Jobs are dated in UTC unless it is; an" >&2
  echo "  earlier version of this hub dated them in Asia/Kolkata. Choose a zone for this run:" >&2
  echo "    BRIDGE_APP_TIME_ZONE=<zone> bash hosting/deploy-heroku.sh" >&2
  echo "  Nothing was changed." >&2
  exit 1
fi

# Config vars. PLAIN goes through the CLI. A secret is written only when this
# run mints it or is handed it, as an exported STDIN_<name> (export is a shell
# builtin, so the value is on no command line).
for name in ${!STDIN_@}; do unset "$name"; done
SECRETS=0
PLAIN=(BRIDGE_BIND=0.0.0.0 CLAUDE_BIN=/app/node_modules/.bin/claude)
if [ "$APP_ONLY" -eq 1 ]; then
  PLAIN+=(BRIDGE_APP_ONLY=1)
  if [ -z "$APP_TOKEN" ]; then
    APP_TOKEN="$(openssl rand -hex 24)"
    export "STDIN_BRIDGE_APP_TOKEN=$APP_TOKEN"; SECRETS=1
    echo "minted a new BRIDGE_APP_TOKEN"
    # A new hub's zone is said outright, in the same write as its token: a run
    # that stops half way must not look like an old hub with no zone.
    if [ -z "$ZONE" ] && [ -z "${BRIDGE_APP_TIME_ZONE:-}" ]; then export STDIN_BRIDGE_APP_TIME_ZONE=UTC; fi
  fi
else
  PLAIN+=(BRIDGE_CODEX_PANEL=1 BRIDGE_CODEX_REQUIRE_API_KEY=1 CODEX_BIN=/app/node_modules/.bin/codex)
  # Token: keep the existing one across deploys (the devices already carry it);
  # mint one only on first deploy.
  if [ -z "$TOKEN" ]; then
    TOKEN="$(openssl rand -hex 24)"
    export "STDIN_BRIDGE_TOKEN=$TOKEN"; SECRETS=1
    echo "minted a new BRIDGE_TOKEN"
  fi
fi
# An `[ test ] && arr+=(...)` one-liner would be a complete AND-OR list whose
# failure (the common case: not in this environment) trips `set -e` and kills
# the deploy. Use a real if.
for name in BRIDGE_APP_TIME_ZONE BRIDGE_APP_FETCH_DOMAINS BRIDGE_APP_SHOP_DOMAINS BRIDGE_APP_RATE_DOMAINS \
  BRIDGE_APP_JOB_DOMAINS BRIDGE_APP_JOBS_PER_HOUR BRIDGE_APP_JOBS_PER_DAY \
  BRIDGE_APP_TEX BRIDGE_APP_TEX_PREAMBLES BRIDGE_APP_TEX_COMMANDS BRIDGE_APP_COMPILES_PER_HOUR; do
  if [ -n "${!name:-}" ]; then PLAIN+=("$name=${!name}"); fi
done
if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  export "STDIN_CLAUDE_CODE_OAUTH_TOKEN=$CLAUDE_CODE_OAUTH_TOKEN"; SECRETS=1
fi

# `heroku config:set` would put a secret in the process list; the Platform API
# takes it on stdin. The reply lists every config var, so it is thrown away.
if [ "$SECRETS" -eq 1 ]; then
  API_KEY="$(heroku auth:token 2>/dev/null)" || { echo "ERROR: heroku auth:token failed; nothing was changed" >&2; exit 1; }
  /usr/bin/python3 -c 'import json,os; print(json.dumps({k[6:]: v for k, v in os.environ.items() if k.startswith("STDIN_")}))' |
    curl -fsS -X PATCH "https://api.heroku.com/apps/$APP/config-vars" \
      -H "Accept: application/vnd.heroku+json; version=3" -H "Content-Type: application/json" \
      -H @<(printf 'Authorization: Bearer %s\n' "$API_KEY") --data-binary @- >/dev/null ||
    { echo "ERROR: could not write the secrets to $APP" >&2; exit 1; }
  for name in ${!STDIN_@}; do unset "$name"; done
fi
heroku config:set -a "$APP" "${PLAIN[@]}" >/dev/null
echo "config vars asserted"

# Stage a minimal app dir and push it. A fresh scratch clone per run keeps
# this stateless; Heroku's build cache still makes repeat builds fast.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"; rm -f "$GIT_CONFIG_GLOBAL"' EXIT
cp "$BRIDGE_SRC" "$STAGE/claude-safari-bridge.js"
cp "$APP_JOBS_SRC" "$STAGE/app-jobs.js"
cp "$EIDER_SRC" "$STAGE/eider-manifest.js"
cp "${TEX_SRC[@]}" "$STAGE/"
cp -R "$FONTS_SRC" "$STAGE/fonts"
# With the lockfile there, Heroku's Node buildpack installs with `npm ci`.
cp "$HERE/heroku/package.json" "$HERE/heroku/package-lock.json" "$HERE/heroku/Procfile" "$STAGE/"
git -C "$STAGE" init -q
git -C "$STAGE" -c user.email=bridge@local -c user.name=bridge add -A
git -C "$STAGE" -c user.email=bridge@local -c user.name=bridge commit -qm "bridge hub"
echo "pushing (build takes a minute)..."
git -C "$STAGE" push -q "https://git.heroku.com/$APP.git" HEAD:refs/heads/main -f

# Basic never sleeps; Eco does, and a sleeping hub is a broken hub.
heroku ps:type web=basic -a "$APP" >/dev/null 2>&1 \
  || echo "NOTE: could not set the Basic dyno type — check the account's billing, then: heroku ps:type web=basic -a $APP"

# The token's line: its value only when asked for.
show_token() {
  if [ "$PRINT_TOKEN" -eq 1 ]; then
    echo "  Token:    $2"
  else
    echo "  Token:    not shown. Read it with: heroku config:get $1 -a $APP  (or run this with --print-token)"
  fi
}
is_set() { heroku config:get "$1" -a "$APP" 2>/dev/null | grep -q .; }

URL="$(heroku apps:info -a "$APP" --json | /usr/bin/python3 -c 'import json,sys;print(json.load(sys.stdin)["app"]["web_url"].rstrip("/"))')"
if [ "$APP_ONLY" -eq 1 ]; then
  CHECK_PATH=/app/health; CHECK_TOKEN="$APP_TOKEN"
else
  CHECK_PATH=/health; CHECK_TOKEN="$TOKEN"
fi
for _ in 1 2 3 4 5 6; do
  sleep 5
  if curl -fsS -H @<(printf 'Authorization: Bearer %s\n' "$CHECK_TOKEN") "$URL$CHECK_PATH" >/dev/null 2>&1; then
    echo ""
    echo "hub is UP: $URL"
    if [ "$APP_ONLY" -eq 1 ]; then
      echo "App-only: everything but /app/* and /health answers 404. In the app, enter:"
      echo "  Hub URL:  $URL"
      show_token BRIDGE_APP_TOKEN "$APP_TOKEN"
      UNSET=""
      for name in BRIDGE_APP_FETCH_DOMAINS BRIDGE_APP_SHOP_DOMAINS BRIDGE_APP_RATE_DOMAINS BRIDGE_APP_JOB_DOMAINS; do
        is_set "$name" || UNSET="$UNSET $name"
      done
      # Secrets a full hub used and this one does not: still on the app, where
      # anything that reads the environment finds them. Unsetting is the
      # owner's call, so it is only said.
      SPARE=""
      for name in BRIDGE_TOKEN CODEX_API_KEY EIDER_MANIFEST_SECRET; do
        if is_set "$name"; then SPARE="$SPARE $name"; fi
      done
      if [ -n "$SPARE" ]; then
        echo "Set but unused on an app-only hub:$SPARE"
        echo "  Remove them: heroku config:unset$SPARE -a $APP"
      fi
      if [ -n "$UNSET" ]; then
        echo "Not set:$UNSET"
        echo "  Those jobs are refused (shopping instead answers unverified). Hosts: docs/APP-JOBS.md; set with"
        echo "  NAME=host,host bash hosting/deploy-heroku.sh"
      fi
    else
      echo "Panel gear settings on each device:"
      echo "  Hub URL:  $URL"
      show_token BRIDGE_TOKEN "$TOKEN"
    fi
    if ! is_set CLAUDE_CODE_OAUTH_TOKEN; then
      echo "STILL NEEDED to run Claude: claude setup-token, then"
      echo "  read -rs CLAUDE_CODE_OAUTH_TOKEN && export CLAUDE_CODE_OAUTH_TOKEN && bash hosting/deploy-heroku.sh"
    fi
    if [ "$APP_ONLY" -eq 0 ] && ! heroku config -a "$APP" --json 2>/dev/null | jq -e 'has("CODEX_API_KEY")' >/dev/null; then
      echo "STILL NEEDED for Codex: Dashboard > $APP > Settings > Config Vars"
      echo "  add CODEX_API_KEY without putting it in a shell command"
    fi
    exit 0
  fi
done
echo "hub not answering $CHECK_PATH yet — check: heroku logs --tail -a $APP" >&2
exit 1
