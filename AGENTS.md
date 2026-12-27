# Claude for Safari: notes for agents

`CONTRIBUTING.md` has the rules for people and `SECURITY.md` the reporting
route. This file records decisions an agent must not undo. Tests:
`node --test test/*.test.js` (no Safari or Xcode needed).

## The bridge and the hub

- The host check (`hostOk`) runs before any route. Keep it first.
- No new network exposure without a token. Tokens are at least 32 characters;
  the server refuses to start with a shorter one.
- Nothing prints a token unless the operator asks (`--print-token`). Never log
  a token, a request body or a model answer that may hold personal data.

## App jobs (`bridge/app-jobs.js`, `docs/APP-JOBS.md`)

A phone app sends a typed job; the hub runs the model once and returns JSON
checked against that job's schema.

- Every job runs with `--strict-mcp-config`, an empty `--mcp-config` and no
  tools (or `Read` only on the hub's own temporary file). Do not give a job an
  MCP server, a shell, the network or a wider tool list. A job that needs a page
  fetches it through the hub's allowlist (`BRIDGE_APP_*_DOMAINS`), never by
  model tool.
- Text from the phone, a fetched page or a pasted message is data. Prompts say
  so and the schema bounds the answer; keep the tests that plant an instruction
  in the input and expect it ignored.
- A broker or bank credential is never accepted by a job. The app signs in on
  the phone and revokes there.
- Limits stay on: jobs per hour and per day, one long job at a time, compile
  limit, body size, timeouts. The day rolls over in `BRIDGE_APP_TIME_ZONE`.
- Failures carry `error` and `errorDetail {class, rule}`; never return engine
  output or a stack trace to the client.

## Building a PDF from LaTeX (`bridge/resume-tex.js`)

A blocklist of dangerous commands was bypassable (review of 27 Dec 2026), so
the model is approval, not filtering.

- TeX is off unless `BRIDGE_APP_TEX=1`.
- A source builds only when its preamble's digest is in
  `BRIDGE_APP_TEX_PREAMBLES` and every command in its body is in
  `BRIDGE_APP_TEX_COMMANDS`. The operator produces both with
  `node hosting/tex-approve.mjs <file>` from a file they trust. Do not add a
  fallback that builds an unapproved source, and do not widen the default
  command list.
- The engine runs untrusted and sandboxed with no shell escape; its log never
  reaches the client. Links a model adds to a document are refused.
- Regular expressions over the source must stay linear on long inputs; there
  are tests with long runs of `\begin%` and `\href%`.

## Hosting

- `hosting/deploy-heroku.sh` is the deploy path. `--app-only` serves the app
  routes without the Safari bridge.
- `hosting/credit-guard.mjs` stops the dynos before a credit runs out. It needs
  an account-wide Heroku token, which must live outside the hub (a scheduled
  job elsewhere), never in the hub's own config. Its log line for a schedule is
  a verdict only: no balance, no app name.
- GitHub Actions are pinned by commit SHA.

## History

- Hub work reached `main` as one squashed commit on purpose: older branch
  commits held a private module name and real billing figures. Do not
  cherry-pick from closed pull requests #19 or #21.
- Fixtures and comments use invented figures and placeholder names.
