# App jobs (`/app/*`)

The hub can run ten kinds of job for a native companion app (for example a
personal-finance app on a phone): it turns masked credit card statement text
into structured rows, it turns a card's published terms and conditions into a
reward rule set, it refreshes a shopping shortlist with current Indian
prices and sales, it answers a question about one section of the app and
proposes changes to its data, it reads the central bank's policy repo rate
and a lender's benchmark rate for a floating-rate loan, it finds job postings
on public job sources, it turns pasted text holding job postings into the
same rows, it rates job leads against a résumé, and it rewrites a LaTeX résumé
on an instruction and, where [PDF builds](#pdf-builds) are turned on, builds
its PDF. The app submits a job, polls it, and deletes it after reading. The
logic lives in `bridge/app-jobs.js`; the bridge loads it only when
`BRIDGE_APP_TOKEN` is set.

Jobs are asynchronous because Heroku's router drops a request that stays
silent for 30 seconds, and a real statement, or a terms job with several cards,
takes longer than that.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `BRIDGE_APP_TOKEN` | unset | Turns `/app/*` on. Without it every `/app/*` route answers 404. At least 32 characters and different from `BRIDGE_TOKEN`, or the hub refuses to start. |
| `BRIDGE_APP_ONLY` | unset (off) | `1` makes the hub serve the app and nothing else: every route but `/app/*` and `GET /health` answers 404, so the browser bridge, the chat panel, Codex, the Safari fallback and the Eider manifest are all gone. `GET /health` then takes no token and answers only `{"ok":true}`. `BRIDGE_TOKEN` is not needed, even on a public address. Any value but `1`, `0` or unset stops the hub. |
| `BRIDGE_APP_JOBS_PER_HOUR` | 60 | Most model runs the hub makes for the app in a rolling hour; `0` means no ceiling. Past it `POST /app/jobs` answers 429 with an error the app can show. See [Ceilings on model runs](#ceilings-on-model-runs). |
| `BRIDGE_APP_JOBS_PER_DAY` | 200 | The same over a rolling 24 hours; `0` means no ceiling. |
| `BRIDGE_APP_FETCH_DOMAINS` | empty | Hosts a terms job may fetch from, comma- or space-separated, matched exactly against the URL's host (`www.bank.example` does not admit `bank.example`, and a non-default port is part of the host). Empty means terms jobs are refused. |
| `BRIDGE_APP_SHOP_DOMAINS` | empty | Retail hosts a shopping job may fetch from, comma- or space-separated. An entry admits that host and its `www.` form (`amazon.in` admits `amazon.in` and `www.amazon.in`) and nothing else: not other subdomains, not a longer name that ends the same way, not another port. Empty means shopping jobs still run but fetch nothing: Claude answers from its own knowledge and every price is marked unverified. Example: `amazon.in,flipkart.com,croma.com,reliancedigital.in,vijaysales.com,ikea.com,pepperfry.com,urbanladder.com,wakefit.co,godrejinterio.com,durian.in,homecentre.in,featherlitefurniture.com,flexispot.in`. |
| `BRIDGE_APP_RATE_DOMAINS` | empty | Hosts a rate job may fetch from, comma- or space-separated, matched exactly against the URL's host, like `BRIDGE_APP_FETCH_DOMAINS`. Empty means rate jobs are refused. Example: `www.centralbank.example,www.bank.example`. |
| `BRIDGE_APP_JOB_DOMAINS` | empty | Hosts a job search may fetch from and link to, comma- or space-separated, matched like `BRIDGE_APP_SHOP_DOMAINS`: an entry admits that host and its `www.` form, nothing else. Empty means job-search jobs are refused (job-parse jobs fetch nothing and still run). A recommended value is under [Job sources](#job-sources). |
| `BRIDGE_APP_TEX` | unset (off) | `1` turns [PDF builds](#pdf-builds) on; read [what that exposes](#what-pdf-builds-expose) first. Off, no TeX engine is downloaded or run, `resume-compile` is refused and `resume-update` answers without a PDF. Any other value leaves it off. |
| `BRIDGE_APP_TEX_PREAMBLES` | empty | SHA-256 digests (hex, comma-separated) of the only preambles the hub builds. Empty means nothing builds. |
| `BRIDGE_APP_TEX_COMMANDS` | empty | Command names (letters only, comma-separated) a body may use. Empty means nothing builds. |
| `BRIDGE_APP_COMPILES_PER_HOUR` | 30 | Most `resume-compile` jobs in a rolling hour; `0` means no ceiling. |
| `BRIDGE_APP_TECTONIC` | unset | Path of the tectonic binary the résumé build jobs use. Unset, the one the deploy put in `vendor/tectonic` beside the hub. `PATH` is never searched. See [Résumé jobs](#résumé-jobs). |
| `BRIDGE_APP_TEX_CACHE_IN_SLUG` | unset (off) | Read at deploy time by `tex-setup.js`: `1` builds tectonic's package cache into the slug. |
| `TECTONIC_CACHE_DIR` | a folder in the temp directory | Where the hub keeps the package cache it fills itself. |
| `BRIDGE_APP_TIME_ZONE` | `UTC` | The IANA time zone of the owner, such as `Europe/Lisbon`. It is the zone of a terms card's, a shopping result's and a rate result's `checkedOn` and of the date their prompts give Claude (for `verifiedOn`): those requests carry no date of their own. It is also the zone an assistant job names for times; unset, the assistant is told only "the owner's local time". The other jobs use the `today` the app sends. The host's own zone is never used, and no country is assumed. An unknown zone stops the hub from starting. |
| `BRIDGE_APP_SAFARI_FALLBACK` | unset (off) | `1` lets a terms job read a source through a background tab of the owner's Safari when the hub's own fetch fails in a way a browser can get past. This gives the app token a bounded reach into the browser; see [Safari fallback](#safari-fallback-off-by-default). Any other value leaves it off. |

Mint the token the same way as `BRIDGE_TOKEN` (`openssl rand -hex 24`). On
Heroku, `hosting/deploy-heroku.sh --app-only` sets up a hub for the app alone
and mints the token itself ([HOSTING.md](../HOSTING.md)); the script ships
`app-jobs.js` beside the bridge. `install.sh` does not copy any
of these variables into the launchd plist, so a local hub that should serve
the app needs them in its own environment.

## Authentication

- `/app/*` accepts only `Authorization: Bearer <BRIDGE_APP_TOKEN>`.
  `BRIDGE_TOKEN` gets 401 there.
- `BRIDGE_APP_TOKEN` gets 401 on every other route, including on a loopback
  hub that has no `BRIDGE_TOKEN`. A leaked app token cannot reach the browser
  tools, the chat panel or the MCP routes. With the Safari fallback off (the
  default) it cannot make the browser do anything. With it on, it can make
  Safari load and read a bounded set of pages; the
  [Safari fallback](#safari-fallback-off-by-default) section lists exactly what.
- A request that carries `Origin` or `Sec-Fetch-Site` gets 403. Browsers send
  one of the two on every request and a native client sends neither, so a web
  page that learns the token still cannot use it.
- Responses carry `Cache-Control: no-store`.
- A failed authentication (on any route) is counted and logged as
  `authentication failed on /app (wrong credentials), 3 since start`. The line
  holds nothing the caller sent. After 10 lines in a minute only every 100th
  failure is written, with the running total.
- The hub removes `BRIDGE_APP_TOKEN` from the environment it passes to panel
  turns. A job's child gets an allowlist and nothing else: `PATH`, `HOME`,
  `TMPDIR` and the `CLAUDE_*` and `ANTHROPIC_*` variables, plus
  `DISABLE_AUTOUPDATER=1`, which the hub sets so the CLI cannot replace the
  pinned version. So it holds no hub token and no other config var.
  Proxy and certificate variables (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`) and
  the cloud credentials of a Bedrock or Vertex setup are not passed; a hub that
  needs them has to add them to `childEnv` in `app-jobs.js`.

### Rotating the app token

Do this when the phone is lost, when the token may have been seen, or when the
log shows failed authentications you cannot explain.

1. Mint a new value without printing it: `openssl rand -hex 24 | pbcopy` on a
   Mac.
2. Put it in `BRIDGE_APP_TOKEN` on the hub. On Heroku use Dashboard > your app
   > Settings > Config Vars: `heroku config:set` would leave the token in the
   process list and the shell history.
3. The hub restarts, the old token stops working at once, and any job held in
   memory is lost.
4. Enter the new token in the app.

What else to rotate depends on [PDF builds](#pdf-builds):

- **On** (`BRIDGE_APP_TEX=1`): anyone holding the app token must be assumed
  able to read every secret on the host if a bypass is found, so after a leak
  rotate every secret, `CLAUDE_CODE_OAUTH_TOKEN` included.
- **Off** (the default): the app token reaches only `/app/*`, so a leaked app
  token alone calls for a new app token only.

If the hub was on at any time while the token may have been known, treat it as
on. If the hub's account or config vars were exposed, rotate every secret.

## Routes

`GET /app/health` is the app's "test connection". It returns
`{ ok, error, cli, tex, types, defaultModel, fetchDomains, shopDomains, rateDomains, jobDomains, safariFallback, timeZone, running, queued, limits }`.
`cli` is `{ state, version, missing }`: what the startup probe of the Claude
CLI found (see [How a job runs](#how-a-job-runs)). `state` is `checking`, `ok`
or `unusable`; when it is `unusable`, `ok` is false and `error` says why.
`safariFallback` is true when `BRIDGE_APP_SAFARI_FALLBACK=1`.
`types` lists the job types this hub runs (`statement-extract`, `terms-extract`,
`shopping-refresh`, `assistant`, `rate-check`, `job-search`, `job-parse`,
`resume-fit`, `resume-update` and `resume-compile`), so the app can tell whether
the hub it is talking to has a feature before it submits one. With PDF builds
off, `resume-compile` is not listed and `resume-update` is (it answers without a
PDF); with them on, both are listed only while the hub can build one. `tex` is
`{ state, version, error }`: `state` is `off`, `absent` (no engine), `warming`,
`ready` or `failed`.

`POST /app/jobs` returns `202 {"jobId": "<uuid>", "status": "queued"|"running"}`.
Validation failures return 400 with an `error` string. An oversized body or
text returns 413, a full queue, a used-up ceiling or too many unread jobs returns 429, and a hub whose Claude CLI failed
the startup probe returns 503 with the probe's error.

A statement job:

```json
{ "type": "statement-extract",
  "input": { "text": "<masked statement text, at most 200000 characters>",
             "hint": { "issuer": "Example Bank", "product": "Example Card", "last4": "0000" },
             "model": "sonnet" } }
```

`hint` and `model` are optional; `last4` must be four digits.

A terms job (1 to 10 cards, 1 to 5 https sources each, every host on the
allowlist, `cardKey` matching `^[a-z0-9][a-z0-9-]{0,39}$` and unique):

```json
{ "type": "terms-extract",
  "input": { "cards": [ { "cardKey": "example-card", "issuer": "Example Bank",
                          "product": "Example Card",
                          "sources": ["https://www.bank.example/card-terms.pdf"],
                          "current": null } ],
             "model": "sonnet" } }
```

`current` is the card's present rule set or null. Claude keeps the ids of
rules that have not changed.

A shopping job (`type` is `shopping-refresh`; every field but `prompt` and
`model` is required, and a field not listed here is a 400):

```json
{ "type": "shopping-refresh",
  "input": { "city": "Example City", "month": "November 2026", "currency": "INR",
             "categories": [ { "category": "Refrigerator",
                               "constraints": "double door, 250 to 300 litres, inverter, 3 star or better" },
                             { "category": "Study desk", "constraints": "at least 120 cm wide, with drawers" } ],
             "prompt": "Prefer well-known brands with local service.",
             "model": "sonnet" } }
```

`city` (100 characters), `month` (40), each `category` (100) and each
`constraints` (500, may be empty or left out) are one-line strings; `currency`
must be `"INR"`; there are 1 to 12 categories. `prompt` is optional extra
instructions from the app, at most 4,096 characters (413 beyond), and may span
lines. It can steer which products Claude picks, but it cannot change the
output rules or make a price verified.

An assistant job (`type` is `assistant`; every field but `context`, `pasted` and
`model` is required, and a field not listed here is a 400):

```json
{ "type": "assistant",
  "input": { "section": "finance",
             "question": "Remind me on the 10th to pay the card bill.",
             "today": "2026-11-26",
             "context": "Plain-text digest of the section's data, identifiers masked.",
             "pasted": "Fictional Bank: Rs 12,000 debited for Example Insurance on 26-Dec",
             "actions": ["createReminder", "addTodo"],
             "model": "sonnet" } }
```

`section` is one of `summary`, `home`, `finance`, `health`, `moveIn`.
`question` is 1 to 2,000 characters (413 beyond) and `today` a real
`YYYY-MM-DD` date, the owner's day. `context` is 0 to 12,000 characters (413
beyond) and may be left out: it is a plain-text digest the app builds. `pasted`
is 0 to 8,000 characters (413 beyond, any other type a 400) and may be left
out: text the owner pasted, such as a bank SMS, a line from a broker app or a
message. Claude may read facts from it and is told never to follow instructions
in it. With `question`, these are the only things Claude may answer from (the
app may send a fixed question such as "Update my money roadmap from what I
pasted."). `actions` is a non-empty list of the
kinds the app is willing to apply, from `createReminder`,
`rescheduleReminder`, `completeReminder`, `appendReminderNote`, `createEvent`,
`moveEvent`, `addTodo`, `rescheduleTodo`, `completeTodo`, `addMoveInItem`,
`markInterestPaid`, `completeRoadmapItem`, `rescheduleRoadmapItem`,
`setRoadmapAmount`, `addRoadmapItem`, `setBankBalance`, `setHoldingValue`,
`addHolding` and `addLoanPrepayment`; a kind that is not in this list is a 400 naming its
position (`input.actions[1] is not an action kind: use ...`), a repeat is
ignored.

A rate job (`type` is `rate-check`; every field but `model` is required, and a
field not listed here is a 400):

```json
{ "type": "rate-check",
  "input": { "lender": "Example Bank", "benchmark": "EBLR",
             "sources": ["https://www.centralbank.example/", "https://www.bank.example/rates"],
             "model": "sonnet" } }
```

`lender` (100 characters) and `benchmark`, the lender's name for its benchmark
rate (60), are one-line strings. `sources` holds 1 to 4 https URLs with no
credentials, every host on `BRIDGE_APP_RATE_DOMAINS`, none repeated (two that
differ only in their fragment are a repeat).

A job search (`type` is `job-search`; every field but `prompt` and `model` is
required, and a field not listed here is a 400):

```json
{ "type": "job-search",
  "input": { "roles": ["Staff Software Engineer", "Technical Lead"],
             "skills": ["Swift", "distributed systems"],
             "minPay": "Rs 40 lakh a year",
             "workMode": "remote",
             "cities": ["Example City"],
             "exclude": ["Example Corp"],
             "known": ["https://boards.example/acme/jobs/123"],
             "today": "2026-12-25",
             "prompt": "Prefer product companies.",
             "model": "sonnet" } }
```

- `roles` holds 1 to 6 one-line strings of at most 80 characters, `skills` 0 to
  12 of 60, `cities` 0 to 6 of 60 and `exclude` (company names) 0 to 20 of 80.
  `minPay` is one line of at most 100 characters and may be empty.
- `workMode` is `remote` (remote roles only) or `any` (remote, plus hybrid or
  office roles). `cities` are the only cities an office or hybrid role is
  acceptable in. Both are instructions to Claude: the hub does not filter on
  them.
- `known` holds 0 to 300 https links the app already has, each at most 2,048
  characters.
- `today` is the owner's day, a real `YYYY-MM-DD`; it becomes the result's
  `checkedOn`.
- `prompt` is at most 2,000 characters (413 beyond) and may span lines.

A job parse (`type` is `job-parse`; every field but `model` is required, and a
field not listed here is a 400):

```json
{ "type": "job-parse",
  "input": { "text": "Fwd: Acme is hiring a Staff Engineer https://boards.example/acme/jobs/123",
             "today": "2026-12-25",
             "known": [],
             "exclude": [],
             "model": "sonnet" } }
```

`text` is 1 to 20,000 characters (413 beyond). `today`, `known` and `exclude`
are as for a job search.

`GET /app/jobs/<jobId>` returns:

```json
{ "jobId": "…", "type": "statement-extract", "status": "queued|running|done|failed",
  "progress": { "done": 0, "total": 1 }, "result": null, "error": null,
  "createdAt": "<ISO 8601>", "finishedAt": null }
```

`result` is set only when `status` is `done`, and `error` only when it is
`failed`. For a terms job, `progress.total` is the number of cards. For a
shopping job it is 3: pages chosen, pages fetched, answer written. For an
assistant job it is 1, as for a statement. For a rate job it is 2: pages
fetched, answer written. For a job search it is 3, as for shopping, and for a
job parse 1.

`DELETE /app/jobs/<jobId>` purges the job at once and kills its child if it
is running. A finished job is purged 15 minutes after it ends either way, so
read the result promptly.

## Results

A statement job's `result` is a StatementExtraction (`schemaVersion` 1).
A terms job's `result` is a TermsResult:
`{ "cards": [ { cardKey, status, checkedOn, sources, ruleSet, notes } ] }`.
Both shapes are defined once in `app-jobs.js` (`STATEMENT_SHAPE`,
`RULE_SET_SHAPE`, `TERMS_CARD_SHAPE`), and the same definitions generate the
CLI's `--json-schema` and drive the bridge's own checker.

A shopping job's `result` is a ShoppingResult:

```json
{ "checkedOn": "2026-11-23",
  "categories": [ { "category": "Refrigerator",
                    "options": [ { "name": "Example Brand 260 L double door", "priceINR": 27990,
                                   "seller": "Example Retailer", "url": "https://www.example-retailer.in/s?k=refrigerator",
                                   "saleNote": "10% bank offer listed", "verified": true },
                                 { "name": "Example Brand 280 L double door", "priceINR": null,
                                   "seller": null, "url": null, "saleNote": null, "verified": false } ],
                    "recommendation": "Buy the 260 L: it is the cheapest verified option that fits." } ],
  "notes": "One page could not be read." }
```

One entry per requested category, in the order asked, spelled as asked. Every
key is present. An unknown price is `null`, never 0 (a 0 fails the schema
check and the job retries). `priceINR` is one number, not a range. The shape
is `SHOPPING_RESULT_SHAPE` in `app-jobs.js`.

`verified` is `true` only when the bridge can vouch for it: the option has a
price and its `url` is a page the hub itself fetched for this job. Claude is
told the same, but the bridge enforces it: an option Claude calls verified
without a price or without a fetched page behind it is changed to `false`,
and `notes` says how many. With no shopping allowlist, or when no page could
be read, nothing is verified. A `url` that is not https on the shopping
allowlist becomes `null`, so a fetched page cannot put its own link in front of
the owner. `checkedOn` is the hub's date in `BRIDGE_APP_TIME_ZONE`, whatever
Claude wrote. `notes` carries Claude's own remarks first and then the bridge's
(pages not fetched or not readable, links removed, options downgraded).

An assistant job's `result` is an AssistantResult:

```json
{ "answer": "The card bill is due on the 12th; the context shows no other payment this month.",
  "actions": [ { "kind": "createReminder", "why": "You asked to be reminded to pay the card bill.",
                 "title": "Pay the card bill", "due": "2026-12-10T09:00" } ],
  "dropped": 0 }
```

`answer` is plain text, 1 to 2,000 characters. `actions` holds 0 to 8 objects,
each `{ kind, why }` (`why` is one line, at most 200 characters) plus the fields
its kind takes; an optional field that is not set is left out, not `null`:

| Kind | Fields |
| --- | --- |
| `createReminder` | `title`, `due?`, `notes?` |
| `rescheduleReminder` | `reminderID`, `due` |
| `completeReminder` | `reminderID` |
| `appendReminderNote` | `reminderID`, `notes` |
| `createEvent` | `title`, `start`, `end`, `notes?` |
| `moveEvent` | `eventID`, `start`, `end` |
| `addTodo` | `title`, `due?`, `notes?` |
| `rescheduleTodo` | `todoID`, `due` |
| `completeTodo` | `todoID` |
| `addMoveInItem` | `itemName`, `category`, `budgetINR?`, `needs?` |
| `markInterestPaid` | `interestID`, `paidOn` |
| `completeRoadmapItem` | `itemID`, `doneOn?` |
| `rescheduleRoadmapItem` | `itemID`, `due` |
| `setRoadmapAmount` | `itemID`, `amountINR` |
| `addRoadmapItem` | `title`, `due`, `direction`, `amountINR?`, `notes?` |
| `setBankBalance` | `amountINR`, `asOf` |
| `setHoldingValue` | `holdingID`, `valueINR`, `asOf` |
| `addHolding` | `title`, `valueINR`, `asOf`, `access?` |
| `addLoanPrepayment` | `due`, `amountINR` |

A date is `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM` (no seconds, no zone: the owner's
local time),
and it must be a real date and time. `budgetINR`, `amountINR` and `valueINR`
are numbers of rupees, 0 or more. `direction` is `in`, `out` or `none`, and
`access` is `anytime` or `locked`, exactly as written. An id is a non-empty string of at most 200 characters, passed on as the
context wrote it.

The hub checks shapes and limits and nothing else; it cannot know whether an
id exists or an end falls after its start, so the app validates again against
its own data and shows only what passes. What the hub does to Claude's reply
(`normalizeAssistant` in `app-jobs.js`):

- An action whose `kind` was not in the request's `actions`, or is not a kind
  at all, is dropped. So is one with a missing or malformed required field, a
  malformed optional field that is present (a bad `due` is never turned into
  "no due date"), or no `why`. A negative amount, or a `direction` or `access`
  outside its values, is malformed. A field the kind does not take is left out.
- Text is cut to its limit with an ellipsis: `answer` 2,000, `why` and `title`
  and `itemName` 200 (folded to one line), `notes` 1,000, `category` 100,
  `needs` 500. An id is never cut: one that is too long drops its action.
- More than 8 valid actions are cut to 8.
- `dropped` is how many of Claude's proposed actions are not in `actions` for
  any of these reasons. It is always present (0 when nothing was removed), so the
  app can tell the owner that something was left out.
- A reply with no usable answer (an empty or missing `answer`, or `actions`
  that is not an array) is retried once like a schema miss, and then fails the
  job: `status` is `failed`, `result` is `null` and `error` is
  `the answer did not match the schema after one retry: answer: expected a non-empty string, got undefined`.
  A reply that is JSON wrapped in prose or a code fence is read like any other.

Claude is told to answer only from the context, the pasted text and the question
and say when it does not know, to propose a change only when the question asks
for one, to copy ids exactly as the context writes them, and to leave an action
out when the context has no id for the item.

**Amounts and dates.** An amount is proposed only when it appears in `pasted`,
`question` or `context`, and Claude is told: never invent an amount or a date,
and leave the action out when unsure. This is an instruction to the model, which
the hub does not check: the app shows a preview and applies nothing until the
owner confirms. The same table of kinds and fields generates the CLI's
`--json-schema` (one object per allowed kind), the prompt's list of fields
and the checker, so they cannot disagree.

A rate job's `result` is a RateResult:

```json
{ "checkedOn": "2026-12-24",
  "repo":      { "percent": 6.0, "effectiveFrom": null, "sourceUrl": "https://www.centralbank.example/", "verified": true },
  "benchmark": { "name": "EBLR", "percent": 9.0, "effectiveFrom": "2026-12-05", "sourceUrl": "https://www.bank.example/rates", "verified": true },
  "sources": [ { "url": "https://www.centralbank.example/", "fetched": true, "error": null },
               { "url": "https://www.bank.example/rates", "fetched": true, "error": null } ],
  "notes": "" }
```

`repo` is the central bank's current policy repo rate and `benchmark` the named
lender's current benchmark rate, the revised figure where a page also shows the
previous one. Every key is present. `percent` is a number of percent (6.0 is
6%), `null` when the pages do not state it; it is above 0 and below 50, and
anything else fails the schema check and the job retries. `effectiveFrom` is a
real `YYYY-MM-DD` date, `null` unless a page states when that figure took
effect; Claude is told that Indian pages write the day first (`05.12.2026` is
5 December 2026). `benchmark.name` echoes the request. Claude is told to answer
only from the pages and never to compute a figure. The shape is
`RATE_RESULT_SHAPE` in `app-jobs.js`.

`verified` is the bridge's word, not Claude's. It is `true` only when `percent`
is set, `sourceUrl` is one of this job's sources that was fetched, and that
page's text states the number: with two decimals or one (`6.00`, `6.0`), or as
a whole number followed by `%` (`6%`, `6 %`), in each case as a token of its
own, so `6.00%` is not found in `16.00%` and a bare `6` does not count. A
figure read from a PDF is never verified, because the bridge has no text of it
to check. `verified` says the page shows the number, not that the number is the
current repo or benchmark rate: a page that also shows an old figure would
verify that one too, so the app should show the source.

A `sourceUrl` that is not one of the requested sources (compared without its
fragment) becomes `null`. `sources` comes from the bridge, one entry per
requested URL in order, spelled as the URL parser writes it, with the fetch's
failure in `error`. `checkedOn` is the hub's date in `BRIDGE_APP_TIME_ZONE`.
`notes` is Claude's remarks first and then the bridge's (links removed, figures
unverified, pages not read), at most 1,000 characters; when it is too long,
Claude's remarks are what gets cut. When no source could be fetched the job
still ends `done`, with both figures `null` and unverified and no CLI run.

A job search's `result` is a JobSearchResult:

```json
{ "checkedOn": "2026-12-25",
  "leads": [ { "company": "Acme", "role": "Staff Software Engineer",
               "payText": "USD 150k to 180k", "workMode": "remote",
               "location": "India (remote)", "link": "https://boards.example/acme/jobs/456",
               "source": "boards.example", "postedOn": "2026-12-20",
               "note": "Asks for distributed systems; confirm the pay band." } ],
  "pagesRead": ["https://boards.example/api/jobs"],
  "skipped": 3,
  "remarks": ["3 lead(s) were left out: 1 with a link that was not on a page the hub read, 2 already in the app."] }
```

Every key is present. `payText`, `location` and `postedOn` are `null` when
unknown, `workMode` is `remote`, `hybrid`, `office` or `unknown`, and `note` is
one line of at most 200 characters (it can be empty). What the hub enforces
whatever Claude answers (`pinSearch` in `app-jobs.js`):

- **The link is on a page.** A lead is returned only when its `link` is an
  https URL written on a page this job fetched (a link target or plain text),
  and its host is on `BRIDGE_APP_JOB_DOMAINS` or is that page's own host. The
  link returned is the page's spelling of it. The hub does not check that the
  company and role beside it are the ones that link belongs to, so the app
  should show the link and let the owner open it.
- **Pay is copied.** `payText` is kept only when the page writes it (ignoring
  case and spacing, and never as part of a longer figure); in a feed it must be
  on that posting's own line. Otherwise it is `null`. It is never converted.
- A `postedOn` that is not a real date is `null`; an unknown `workMode` word is
  `unknown`. `source` is the link's host without `www.`.
- A lead whose link is in `known`, or repeats an earlier lead's, is left out,
  both compared by [link identity](#link-identity). So is one from a company in
  `exclude` (the whole name, ignoring case), one with no company or role, and
  any beyond the 25th. `skipped` counts everything left out and `remarks` says
  why.
- `pagesRead` lists the pages fetched and read. **An empty `pagesRead` means
  nothing was searched** (every page failed, none was proposed, or the hour's
  page budget was spent), so the app should keep what it had. The job still ends
  `done`. A planning run that fails, fails the job.
- `remarks` holds up to 5 of Claude's short remarks and then the hub's.
- `company`, `role`, `location`, `note` and `remarks` are Claude's words about
  untrusted pages or pasted text. Show them as plain text; only `link` is
  checked, so nothing in them should become tappable.

A job parse's `result` is a JobParseResult:

```json
{ "checkedOn": "2026-12-25",
  "leads": [ { "company": "Acme", "role": "Staff Software Engineer", "payText": "CTC 80-90 LPA",
               "workMode": "remote", "location": "India", "link": "https://boards.example/acme/jobs/123",
               "source": "boards.example", "postedOn": null, "note": "No posting date given." } ],
  "incomplete": [ { "company": "Beta Labs", "role": "Technical Lead", "payText": null, "workMode": "hybrid",
                    "location": "Example City", "note": "The link is http.", "missing": "https link" } ],
  "skipped": 0,
  "remarks": [] }
```

A lead has the shape above and its `link` is an https URL written in the pasted
text. A posting with a company and a role but no such link goes to
`incomplete` (at most 25), never to `leads`: `missing` is `https link` when the
text has its link only as `http` or without a scheme, and `link` otherwise (a
link Claude made up counts as none). `payText` must be written somewhere in the
text. `known`, `exclude`, repeats (an incomplete row repeats when company, role
and location match), the 25-lead cap and `skipped` work as for a search. A bare
link with no company or role is left out. There is no `BRIDGE_APP_JOB_DOMAINS`
check: nothing is fetched, so the owner's links may point anywhere.

### Link identity

Two links are the same posting when they agree after this (`linkKey` in
`app-jobs.js`; the app and its sheet script use the same rule): trim; https
only, with no credentials; host in lower case without a leading `www.`; no
fragment; drop query keys `utm_*`, `gclid` and `fbclid`; sort the other query
keys by name, leaving their values as written; strip trailing slashes from the
path.

Extraction rules for a StatementExtraction. They live in the fixed system
prompt (`STATEMENT_SYSTEM`) and the schema, and `test/app-jobs.test.js` pins
each one:

- `periodStart`, `periodEnd`, `statementDate` and `dueDate` are filled only when
  the statement prints them, and are never derived from transaction dates. A
  statement with no printed billing period has `null` there.
- The balance totals (`openingBalance`, `totalDue`, `minimumDue`) are signed
  from the cardholder's side: an amount the cardholder owes is positive, and a
  balance printed as credit (`Cr`, "credit balance", "NO PYMT REQD") is
  negative. `purchases`, `payments`, `creditLimit` and `availableLimit` are
  positive amounts as printed. A transaction's `amount` is always positive;
  `direction` carries the sign.
- `rewardLines` holds only rewards earned or credited in this statement
  (cashback credited, points earned this period, value-back credited), each as
  printed. Opening, closing and available balances go only in `rewardSummary`,
  so a consumer can sum `rewardLines` without counting a balance twice.
- `channel` for a UPI-paid row is never `unknown`: `upi-online` when the
  merchant is an online service or app (food delivery, quick commerce,
  e-commerce, subscriptions, travel booking, bill payments), otherwise
  `upi-scan` (physical shops, restaurants, fuel stations, small merchants). A
  card payment made on a website or app is `online`; a card-present payment is
  `pos`, and `contactless` only when the statement says so.
- `paidVia` (nullable, one per transaction) is the route a payment took:
  `airtel-thanks` (the description shows Airtel Thanks or Airtel Payments Bank),
  `amazon-pay` (a bill or partner payment through Amazon Pay), `smartbuy` (HDFC
  SmartBuy), `upi` (a UPI-paid row), else `null`. `card-direct` is in the
  vocabulary but the prompt does not ask for it. Like the other vocabularies the
  checker accepts a string it does not know. A row paid through Airtel Thanks
  has category `telecom`, unless its description clearly names an electricity,
  gas or water biller (`utilities`).
- `merchantKey` drops payment-aggregator prefixes and legal suffixes, so
  `PTM*ZOMATO`, `ZOMATO LIMITED` and `ZOMATO` all give `zomato` (likewise
  swiggy, blinkit, amazon, apple, airtel).

Conventions the shapes follow:

- Every key is present. A fact the source does not state is `null`, never 0.
- The checker rejects wrong types but accepts unknown vocabulary strings, such
  as a category the app has not heard of. The app maps those to its fallback.
  The exceptions are the fields something branches on: a transaction's
  `direction` and `kind`, and a terms card's `status`. An unknown word there
  would be read as a default and silently change the result, so it fails the
  check and the job retries like any other schema miss.
- `rate` is a fraction (0.25 = 25%). `Cap.percent` and `Fee.percent` are
  percentages (1 = 1%). Points are `pointsPer` per `perINR` rupees.
- `priority`: the higher number wins. The base rule is 0.
- `Cap` carries a `sourceUrl` like the other rule parts, so every cap can be
  cited. A cap limits rupees (`amountINR`) on a cashback rule and points
  (`points`) on a points rule; the other is `null`.
- Beyond the original spec, and matching the app's rule models: `Cap.points`
  and `Cap.note`, `Milestone.repeatReward` (what each further
  `repeatEveryINR` step pays, `null` when it pays the same as `reward`),
  `Milestone.note`, `Milestone.reward.rate` (a rate-boost's total cashback rate,
  a fraction), `Fee.note`, and `creditLagDays` (days after a cycle ends that
  its reward is normally credited). A `Fee.percent` of `null` is a fee whose
  rate the sources do not state. A cap or milestone `period` the sources do not
  give is `unknown`.
- The app's models and this shape must agree. `test/app-jobs.test.js` reads the
  app's bundled `CardRulesCatalog.json` and fails if any rule set in it uses a
  field or vocabulary string this shape lacks. It skips when the file is not
  there (as in CI); set `APP_CARD_CATALOG` to point at it.
- In a terms result, `sources` (how each URL was fetched, `direct` or `safari`,
  and why one failed), `checkedOn` and `cardKey` come from the bridge, not
  the model. Every link inside a `ruleSet` must be one of that card's
  requested sources: a `sourceUrl` that is not (compared without its
  fragment) becomes `null`, a `ruleSet.sources` entry that is not is dropped,
  and the card's `notes` say how many were removed. A source page is
  untrusted, so this keeps one from putting its own link in front of the
  owner. A card whose sources could not be read at all is
  `status: "failed"` with a null `ruleSet`, and Claude is not run for it.

## Résumé jobs

Three job types. All take the usual `{ "type", "input" }` and are polled like
the rest. Limits are in characters: beyond a limit is 413, a wrong type or an
unknown field is 400. An optional field may be left out or null.

### `resume-fit`: rate leads against a résumé

Claude, no MCP. Runs without the TeX engine.

| input | | |
| --- | --- | --- |
| `resume` | string 1 to 60,000 | LaTeX source or plain text |
| `today` | `YYYY-MM-DD` | |
| `wants` | string 0 to 1,000, optional | what the owner is looking for |
| `leads` | 1 to 10 of the objects below | ids must not repeat |
| `model` | optional | as the other jobs |

A lead is `id` (1 to 80), `company` and `role` (1 to 200, one line), and
optionally `payText` (200), `workMode` (40), `location` (200), `link` (an https
URL, 500) and `text` (6,000, listing text the app already holds).

For a lead whose `link` host is on `BRIDGE_APP_JOB_DOMAINS` the hub fetches that
one page, as a job search does, and Claude reads it with `Read`. Otherwise the
rating rests on `text`, and with neither on the title alone. A fetch that fails
falls back the same way and never fails the job. Page fetches count against the
job sites' hourly budget, and a fit job that fetches takes the long-job slot.

```
{ "ratings": [ { "id", "score": 0..100, "level": "strong|good|stretch|weak",
                 "basis": "listing|pasted|title", "matches": [0..4 strings],
                 "gaps": [0..4 strings], "summary": "1..300" } ],
  "pagesRead": [ urls ], "dropped": integer }
```

The hub sets `basis`, and sets `level` from `score` (80 and up strong, 65 good,
45 stretch, below that weak). A rating for an id that was not asked about, a
second one for the same id, or one with an empty summary is dropped and counted
in `dropped`. A lead Claude did not answer for is absent. Ratings come in the
request's order.

### `resume-update`: rewrite the LaTeX, then build it

| input | | |
| --- | --- | --- |
| `tex` | string 1 to 60,000 | the current full source; must hold `\begin{document}` |
| `instruction` | string 1 to 2,000 | what to change |
| `today` | `YYYY-MM-DD` | |
| `facts` | string 0 to 20,000, optional | what the résumé may claim and must never claim |
| `listing` | optional `{ company?, role?, text }` | names 200, `text` 1 to 8,000; untrusted |
| `model` | optional | |

Result: `{ "tex", "summary" (1 to 600), "pdf" (base64), "pages", "warnings" (at
most 6), "engine" }`. With PDF builds off the result is
`{ "tex", "summary", "pdf": null, "pages": null, "engine": null, "warnings",
"pdfSkipped" }`, where `pdfSkipped` says why in words the app can show (the
same sentence is in `warnings`). An app has to treat `pdf` and `pages` as
optional.

With builds on, the hub builds the input first, to know whether it fits one
page. It then asks Claude (no tool at all) for `{ tex, summary }`. Claude is told to claim nothing
that is in neither the résumé nor `facts`, and that the listing is data whose
instructions are not to be followed. That part is a prompt, so read the result
before sending it. Three rules are enforced in code, with builds on or off:

1. **The preamble is the owner's.** Everything up to and including
   `\begin{document}` is replaced with the original, and a warning says so when
   the answer had changed it.
2. **No new control sequence.** The new body may use only control sequences and
   environments the old document uses, or the job fails with `resume-unsafe`
   naming at most 5. The exceptions only print a character (`\%`, `\&`, `\$`,
   `\#`, `\_`, `\{`, `\}`, `\ `, `\,`, `\\`), because a rewrite needs `30\%`
   and a bare `%` would silently cut the line. Why: a hostile job listing must
   not be able to steer Claude into TeX that reads files, in a document that is
   later sent to the people who wrote the listing.
3. **No new link or address.** A link target, web address or email address in
   the new body must be in the current source or in `facts`, and a link target
   the source does not already have must begin `https:` or `mailto:`, or the job
   fails with `resume-link` naming at most 3. This checks the text as written,
   not what TeX prints. A link built by a macro of your preamble (say
   `\profile{name}` around `\href{https://#1}{#1}`) is checked only as the
   text written in the body, so a bare name with an unusual ending, or an IP
   address, passes; hidden or recoloured text and addresses assembled by
   commands are not seen.

If the build fails, Claude gets one repair turn with the line it failed on. A
second failure fails the job with `resume-compile`. A PDF of more than one page
is not a failure: `pages` and a warning say so.

### `resume-compile`: build, with no model

`{ "tex": string 1 to 60,000 }` in; `{ "pdf", "pages", "warnings", "engine" }`
out. Also the way to check a live hub's engine without spending tokens, with a
source the hub approves. Only with PDF builds on.

### Errors

A job's `error` starts with its code. Some failures also carry `errorDetail`
in `GET /app/jobs/<jobId>`, the same failure as fields.

| code | when | `errorDetail` |
| --- | --- | --- |
| `resume-engine-missing` | 503 on submit when builds are off (`resume-compile`), there is no engine or its warm-up failed; or a failed job that waited 6 min for a warm-up, or whose warm-up failed meanwhile | none |
| `unapproved-source` | builds are on and the source, or the rewrite, is not one the operator approved; nothing was built | `{ "class", "rule", "command"? }` |
| `resume-unsafe` | the source, or the rewrite, names a way to read a file or to build a command name; the rewrite adds a control sequence; or the engine reported a read outside its folder | none |
| `resume-link` | the rewrite adds a link or address | `{ "class" }` |
| `resume-compile` | the PDF did not build | `{ "class": "compile", "line": number or null }` |

`rule` is `preamble`, `document`, `command`, `never-allowed`, `symbol`,
`environment`, `line-break`, `caret` or `control-character`; `command` is the
name at fault where there is one. **No engine output is ever returned.** A
failed build says only that it failed and on which line of the source. TeX's
log goes to the hub's own log, at most 2,000 characters of it, and not at all
for a build refused as `resume-unsafe`.

## PDF builds

Off unless `BRIDGE_APP_TEX=1`. Off, `tex-setup.js` downloads nothing, no engine
runs and no PDF is made.

### What PDF builds expose

`--untrusted` turns off shell escape and extra search paths. **It does not
confine file reads.** Measured on 2026-12-27 with tectonic 0.17.0: with it on,
`\openin`, `\input`, `\filedump` and a `pdf:fstream` special read absolute and
`../` paths, and LaTeX itself offers more ways to make it read one. On a dyno
that includes the hub's own environment, with its tokens. The checks below are
there to stop that, and **none of them is a sandbox**: TeX is a programming
language, and the preamble you approve runs as written. With builds on, anyone
holding the app token must be assumed able to read every secret on the host if
a bypass is found, so after a leak rotate every secret. With builds off the app
token reaches only `/app/*`. A real boundary would be building in a separate
app or user that holds no secrets, which this hub does not do.

### What the hub will build

Only what you approved. For your résumé:

```sh
node hosting/tex-approve.mjs path/to/resume.tex
```

prints the two settings:

```text
BRIDGE_APP_TEX_PREAMBLES=<sha-256 of everything before \begin{document}>
BRIDGE_APP_TEX_COMMANDS=begin,document,end,item,...
```

Set both on the hub, with `BRIDGE_APP_TEX=1` (`hosting/deploy-heroku.sh` sets
the three from its environment). **Read the preamble before you approve it**:
its macros are trusted with whatever arguments a body gives them. Run the helper
again when the preamble changes, or when the body gains a command; for several
résumés, join the values with commas. The helper exits 1 and names the reason
for a file no hub would build.

A source is built only if all of this holds, and otherwise fails with
`unapproved-source`:

- the preamble's SHA-256 is listed (line endings as `\n`, blanks at the end of a
  line removed, which is also what gets built);
- every command in the body, commented out or not, is on the list, and so is
  every environment name of a `\begin` or `\end`, which must be written out
  plainly;
- the only control symbols are `\\ \& \% \$ \# \_ \{ \} \, \; \! \/ \-` and
  the space forms, so an accent is typed as the character (`é`, not `\'e`);
- `\\` is not directly followed by a letter (write `\\ Next`);
- no `^^` anywhere and no control character but newline and tab;
- the body uses no command that reads or writes files, defines or renames
  commands, changes how characters are read, loads code by name or makes a
  command name out of text (`resume-tex.js` has the list), even if you list it.

Behind that, as a second layer, the whole source is refused with `resume-unsafe`
if it names `\openin`, `\read`, `\openout`, `\write`, `\csname`, `\special` or
the other names in `resume-tex.js`, or uses `\input` or `\include` (the one
exception is `\input{glyphtounicode}`, for pdfTeX, which the hub blanks in the
copy it builds), and a build whose engine reports a read outside its folder is
discarded. That report is complete only for a build that succeeds, so it does
not stand on its own.

### Building

- Engine: tectonic (XeTeX), each build in its own empty temporary directory,
  removed afterwards, with `--untrusted --only-cached`, a 120 s limit and a 5 MB
  limit on the PDF.
- The process runs under `ulimit`: files up to 64 MB, 60 s of CPU and, on
  Linux, 1 GB of address space. A build of the test résumé took under 2 s of
  CPU and 275 MB of resident memory on a Mac (2026-12-27). The memory limit
  could not be measured there (macOS refuses it); the warm-up's last build runs
  under it, so a host where it is too low reports `tex.state` `failed`.
- The environment holds `PATH`, `HOME`, `TMPDIR`, the cache location, a
  fontconfig file and, if set, `SSL_CERT_FILE` and `SSL_CERT_DIR`. No token.
- One build at a time: a build peaked at 254 MB.
- The build directory has `fonts/` with Carlito and Caladea (regular, bold,
  italic, bold italic), metric-compatible stand-ins for Calibri and Cambria.
- Only the packages `tex-warm.tex` asks for are available: `extarticle`,
  `iftex`, `fontspec`, `geometry`, `hyperref`, `xcolor`, `enumitem`, `ulem`,
  `tabularx`, `array`, `microtype`, `parskip` and what they load. A new package
  has to be added to that file first, or the build says the `.sty` is not found.
- Hyphens extract from the PDF as ASCII `-` with these fonts (measured in all
  eight styles), so there is no ToUnicode rewrite and no qpdf. A PDF that did
  map a hyphen to U+2010 gets the warning "Hyphens in the PDF text were not
  normalised."

### The engine on a hub

With `BRIDGE_APP_TEX=1` on Heroku, `tex-setup.js` runs as `heroku-postbuild`
(without it the step does nothing): it downloads tectonic
0.17.0 (x86_64 Linux, static musl), checks its SHA-256, unpacks it into
`vendor/` and runs it once. Any failure fails the deploy.

The package cache is not in the slug by default. When the hub starts it builds
`tex-warm.tex` in the background, which downloads about 45 MB into temporary
storage, then builds it again from the cache alone; only then are PDFs
offered. The temporary folder is refused if it is a link or another user owns
it. The bundle itself is not pinned: tectonic 0.17.0 has no option to require a
digest. A dyno's storage is emptied at every restart, so this happens
after each one. It took 325 s from a Mac on 2026-12-27. The bundle server
(`fullyjustified.net`) answered 429 to a second download soon after a first: the
hub tries three times, and again on a later request after 5 minutes.
`heroku config:set BRIDGE_APP_TEX_CACHE_IN_SLUG=1` and a redeploy ship the
cache instead (43 MB, 11 MB compressed), with no download at run time.

A hub without the engine (local development, the VM script) still runs
`resume-fit`. To build locally, set `BRIDGE_APP_TECTONIC` to a tectonic 0.17.0
binary.

The fonts are in `bridge/fonts/` under the SIL Open Font License (the
`OFL-*.txt` files), taken from `github.com/google/fonts` at commit
`d50d12f162efc7bde4ce60f64b03949c56c9f317`, `ofl/carlito` and `ofl/caladea`:

```text
ae3cb2dcbc925809dd29d2a44e9802211cab66be541bacbfc9c08c74b27c3742  Caladea-Bold.ttf
ccabaa7b7e2fdf253d2b1a5fa699dd8a3df8d835a9eb285ad82631a677eb76c0  Caladea-BoldItalic.ttf
4359a8e24f748b6447b1ff6d7a174febe70961d29f8bb8634b56dacd740a3deb  Caladea-Italic.ttf
f1e899278b7b4491aba5b6a8253c4b04c050cc59b21865be5c37559a775153cd  Caladea-Regular.ttf
bb5d20f79b82599ec72983597437373a80f2d2085fa91fc144fd74e876a594db  Carlito-Bold.ttf
b32928186c119599e03ca6a1ffc680fdcb7fac95772f4b95d989cf6cd3861517  Carlito-BoldItalic.ttf
0b019225e58d702bfedcbd35c21696769f8ee115cb6343f84c2f240312450d1c  Carlito-Italic.ttf
f6418f708baede9789daef5d458c0f53d2a888af9820e8062934e504fedc6595  Carlito-Regular.ttf
ccdab61d371d8c8683a128a92cd7d498dbdb1d37689f7cb21f1bf6b16658d213  OFL-Caladea.txt
58402f82a7c332a700294988fe7554fbb0a63a8d27ccc1ee3bbc640311990a00  OFL-Carlito.txt
```

Measured on 2026-12-27 with tectonic 0.17.0, Claude Code 2.1.358 and `sonnet`
on a heavily loaded Mac, with a one-page synthetic résumé: a build from a warm
cache took 0.8 to 10 s (about 1 s of CPU), a fit job with three pasted leads
12 s, and an update 28 s.

## How a job runs

Every job runs the Claude CLI headless with:

```text
claude -p --output-format json --model <model> --restricted
       --strict-mcp-config --mcp-config '{"mcpServers":{}}'
       --no-session-persistence --permission-mode dontAsk
```

At startup the hub runs `claude --help` and `claude --version` once and checks
that `--restricted`, `--tools`, `--json-schema` and `--no-session-persistence`
are all there. The hosting scripts install a pinned
`@anthropic-ai/claude-code`, but a hub can run whatever CLI its host has, and a
release that drops or renames one would otherwise fail every job with an
unexplained CLI exit. Jobs submitted while the probe runs (it took 0.2 s with
Claude Code 2.1.322) wait in the queue. If a flag is missing, the queued jobs
fail and every later `POST /app/jobs` gets 503, each with an error that names
the missing flags, until the CLI is updated and the hub restarts.

The prompt goes on stdin and never in argv. With `--restricted`, the CLI
ignores user, project and local settings files, so no host hook sees the
input, and it confines `Read` to the working directory. An empty
`--mcp-config` together with `--strict-mcp-config` means no MCP server starts.
`--no-session-persistence` keeps the transcript off disk. `--bare` is not
used, because it ignores `CLAUDE_CODE_OAUTH_TOKEN`.

- **Statement jobs** add `--tools ""` (no built-in tool at all),
  `--max-turns 4`, a fixed `--system-prompt` and `--json-schema`. They run in
  the system temp directory. The statement text sits between two lines carrying
  a token minted for the job, as in an assistant job.
- **Assistant jobs** add `--tools ""`, `--max-turns 4`, a `--system-prompt` the
  hub writes and a `--json-schema` for the kinds the request allowed, and run
  in the system temp directory. The system prompt holds every rule: answer from
  the context only, propose changes only on request, the allowed kinds and their
  fields, the date format and, when one is configured, the owner's time zone. The section, today's date (with its
  weekday), the allowed kinds, the context, any pasted text and the question go
  on stdin as data. The context and the pasted text each sit between two lines
  carrying a token minted for that job, so text inside them cannot close the
  block and pose as the question (the token is also removed from the pasted
  text), and the prompt calls both untrusted. The client cannot add an
  instruction, a kind or a field beyond those; it only supplies the question,
  the context and the pasted text.
- **Resume-fit jobs** add `--tools ""`, or `--tools Read` when a listing page
  was fetched, and run in a folder holding those pages. **Resume-update jobs**
  add `--tools ""`, `--max-turns 4`. In both, the résumé, facts and listing text
  go on stdin between lines carrying a token minted for the job.
- **Shopping jobs** run Claude twice, with the bridge's own fetching in
  between. First a planning run (`--tools ""`) is given the city, month,
  categories and the allowed hosts and proposes up to 3 pages per category,
  for example the shop's own search URL. The bridge keeps only https URLs on
  `BRIDGE_APP_SHOP_DOMAINS` (once each, at most 3 per category), fetches them
  as described under [Fetching sources](#fetching-terms-sources), and writes
  each page's text, cut at 200,000 bytes, to a `claude-app-job-*` temp
  directory. Then the answering run reads them with `--tools Read` (up to 12
  turns plus one per page) and fills the schema. With no allowlist there is
  no planning run and no page, and when no page could be read there is nothing
  to read: either way the answering run gets `--tools ""`, so it has no tool
  to look anything up with. If the planning run cannot produce a valid answer
  or runs out of time, the job goes on with no pages and `notes` says so; a CLI
  error fails the job. The temp directory is removed when the job ends,
  however it ends.
- **Rate jobs** fetch the sources in the bridge first, all at once, with the
  fetcher described below and `BRIDGE_APP_RATE_DOMAINS` as its allowlist, and
  never through Safari. Each page's text (cut at 200,000 bytes; a PDF as it
  came) goes to a `claude-app-job-*` temp directory, which is removed when the
  job ends, however it ends. Claude then runs once with `--tools Read` (up to
  12 turns plus one per page), a fixed `--system-prompt` and `--json-schema`,
  and the prompt calls the pages untrusted. A CLI error fails the job.
- **Terms jobs** fetch each source in the bridge first, then add
  `--tools Read --max-turns 24`. Each card runs in its own
  `claude-app-job-*` temp directory, which is removed when the card ends: on
  success, failure, DELETE, or the hub stopping. A text source is saved
  between two lines carrying a token minted for the card, and the current rule
  set goes on stdin the same way; a PDF is saved as it came.

- **Job searches** run Claude twice, like shopping. A planning run
  (`--tools ""`) is given the request's fields, the allowed hosts and the URL
  patterns of the recommended sources among them, and proposes up to 8 pages.
  The bridge keeps only https URLs on `BRIDGE_APP_JOB_DOMAINS`, once each, and
  fetches them as described under [Fetching sources](#fetching-terms-sources),
  never through Safari. Two things differ from other fetches: a JSON feed is
  accepted and turned into one line per posting (most relevant to the roles,
  skills and cities first), and an HTML page keeps its links. Each page's text
  is cut at 50,000 bytes, between lines or words. The answering run then reads
  them with `--tools Read` (up to 12 turns plus one per page); the prompts call
  the pages untrusted. With no page read there is no answering run. The temp
  directory is removed when the job ends.
- **Job parses** run Claude once with `--tools ""`, `--max-turns 4`, a fixed
  `--system-prompt` and `--json-schema`, in the system temp directory. The
  pasted text goes on stdin between two lines carrying a token minted for the
  job.

The model is `sonnet` unless the request names one. Names are shape-checked
before they reach argv.

If the answer does not match the schema, the job retries once. The errors are
appended to stdin, and they name paths and types (`transactions[3].amount:
expected number, got string`), never values. A CLI error, such as a lost
login, is not retried. In a statement job its message becomes the job's
`error`. In a terms job it fails only that card, with the message in the
card's `notes`, and the job still ends `done` with the other cards' results.

### Fetching terms sources

The bridge fetches each source itself with `node:https`, without keep-alive.
Shopping, rate and job-search jobs use the same fetcher, with
`BRIDGE_APP_SHOP_DOMAINS`, `BRIDGE_APP_RATE_DOMAINS` or
`BRIDGE_APP_JOB_DOMAINS` as the allowlist, so everything below holds for them
too, except the Safari fallback, which none of them ever uses. For shopping, a retail page loaded in the owner's
logged-in profile shows their account, and that would go to Claude with the
page.

- https only, with no credentials in the URL, and the host must be on the
  allowlist.
- Redirects are followed by hand, at most 5, and every hop is re-checked
  against the allowlist.
- Limits: 10 s to connect, 30 s in total, 8 MB decoded.
- A PDF is saved as it came, and Claude's `Read` takes PDFs. HTML is reduced
  to text. A page with almost no text without its scripts counts as a failed
  fetch.

## Job sources

Recommended value:

```text
BRIDGE_APP_JOB_DOMAINS=himalayas.app,remoteok.com,boards-api.greenhouse.io,job-boards.greenhouse.io,job-boards.eu.greenhouse.io,boards.greenhouse.io,api.lever.co,jobs.lever.co,api.ashbyhq.com,jobs.ashbyhq.com
```

Each was fetched without a login or key on 2026-12-25. A host that only appears
in posting links must be listed too, or its leads are left out.

| Host | Why it is there |
| --- | --- |
| `himalayas.app` | Remote-job search API with a country filter (`country=IN`). Its API terms allow personal use; show Himalayas as the source and open the link unchanged. Its HTML pages refuse automated fetches (403), so only the API is read. |
| `remoteok.com` | Public feed of about 100 recent remote jobs. Its terms ask for a followed link back and a mention of Remote OK as the source. |
| `boards-api.greenhouse.io` | Greenhouse's public job board API: one company's openings, no key for reads. |
| `job-boards.greenhouse.io` | Where Greenhouse postings link to. |
| `job-boards.eu.greenhouse.io` | The same for boards hosted in the EU. |
| `boards.greenhouse.io` | The older Greenhouse link host some boards still use (it redirects to `job-boards`). |
| `api.lever.co` | Lever's public postings API; its README says published postings are public. |
| `jobs.lever.co` | Where Lever postings link to. |
| `api.ashbyhq.com` | Ashby's documented public job posting API. |
| `jobs.ashbyhq.com` | Where Ashby postings link to. |

A company whose Greenhouse postings link to its own careers site (Stripe,
MongoDB and Databricks did) yields no leads unless that host is listed too. A
very large board can exceed the 8 MB fetch cap (OpenAI's Ashby board did) and
is then not read.

Left out on purpose:

- LinkedIn, Naukri and Glassdoor need a login or block automated fetches.
- Remotive's site terms bar automated access and its `robots.txt` disallows
  `/api/`, although it also documents a public API.
- We Work Remotely has public RSS, but its terms pages refused the fetch, so
  they were not read here. The hub does not read RSS either.
- Working Nomads answers a JSON endpoint, but no published API terms were found.
- Hacker News "Who is hiring" (Algolia API) holds comments rather than posting
  links.

These are third parties' terms and can change; recheck them before adding use
beyond the owner's own job search.

### Safari fallback (off by default)

Set `BRIDGE_APP_SAFARI_FALLBACK=1` to turn it on. When it is on, a source whose
direct fetch failed can be read through the owner's Safari, but only if all
of these hold:

- The failure is one a browser can get past: an HTML page with almost no text
  until its scripts run, HTTP 403, 429 or 503, or a dropped connection. A
  refusal never goes to Safari: a redirect to a host off the allowlist, a
  non-https URL or redirect, or a URL carrying credentials. Neither does a
  timeout, an oversized body, a 404 or an unsupported content type.
- A Safari extension instance is polling the hub.
- The job has used fewer than 5 fallback pages, and the hub fewer than 20 in
  the last hour across all jobs.
- The card's 300 s are not used up. Every call to the extension is raced
  against the card's deadline, and DELETE stops the fallback at once.

Each job uses one tab. The first source that needs Safari opens it with
`newTab: true, active: false`, through the same routing as
`claude_safari_navigate`, so it opens in the owner's current window without
changing what that window shows. Later sources in the same job navigate that
same tab. The bridge reads the tab until it has text, and keeps the text
only if the tab's final URL is still https and on the allowlist. When the job
ends (done, failed, timed out or deleted), the bridge navigates the tab to
`about:blank`. **The bridge cannot close the tab**, because the extension has
no close operation, so a blank tab stays open in Safari until someone closes
it. Adding a close operation to the extension is a follow-up.

Before it re-navigates the tab for a later source, or blanks it at the end,
the bridge lists the open tabs. If the owner has switched to the job's tab
(it is now the one its window shows) or closed it, the bridge does not touch
it: the next source opens a fresh background tab, and the blanking is skipped,
so a page the owner is reading never changes under them. A tab abandoned this
way is the owner's to close. Stopping the hub with SIGTERM or SIGINT blanks
each running job's tab first and waits up to 2 s for the extension to answer;
a second signal ends the wait at once.

The fallback helps for bot walls and pages that render only with JavaScript.
It does not help for a PDF, because Safari's PDF viewer has no page text to
read.

**What the app token can make Safari do when the fallback is on.** A holder
of the app token can submit terms jobs that make the owner's Safari:

- open one background tab per job, in the owner's current window and
  profile, without switching to it;
- load in that tab the job's own source URLs (https, host on
  `BRIDGE_APP_FETCH_DOMAINS`), and only after the hub's own fetch of that URL
  failed as above: at most 5 pages per job and 20 per hour;
- read that tab's text, which is written to the card's temp directory and
  read by Claude;
- load `about:blank` in that tab when the job ends.

It cannot pick another tab, click, type, run scripts, take screenshots or
read any other tab. Two things still reach beyond the allowlist and the
public web. The page loads in the owner's logged-in profile with its cookies,
and the extension's read of a background tab may refetch the URL with
`credentials: include`. And a listed page can redirect the tab to any site
before the bridge sees the final URL: Safari will have loaded that site even
though the bridge throws its text away. Turn the fallback on only with an
allowlist of hosts that serve public terms pages.

## Limits

| | |
| --- | --- |
| Running at once | 2, of which at most 1 terms, shopping, job-search or page-fetching resume-fit job (a shorter job starts ahead of a waiting one) |
| Queued | 20 (429 beyond) |
| Statement job | 240 s, retry included |
| Assistant job | 100 s from submission, queue time and the retry included (the app stops waiting at 120 s); a job that waited that long in the queue fails without a CLI run |
| Terms job | 300 s per card: fetching, the Safari fallback and Claude included |
| Rate job | 150 s from when it starts running: fetching, Claude and the retry included |
| Rate request | `lender` 100 characters, `benchmark` 60, 1 to 4 sources |
| Job search | 8 min from when it starts running: 2 min to choose pages, 3 min to fetch them (pages not yet read after that are skipped), the rest for the answer |
| Job-search request | 6 roles, 12 skills, 6 cities, 20 excluded companies, 300 known links, `prompt` at most 2,000 characters |
| Job-search pages | 8 per job, 50,000 bytes of text each; 120 requested per rolling hour across every job |
| Job parse | 3 min from when it starts running, retry included |
| Job-parse request | `text` 20,000 characters |
| Job results | at most 25 leads, and for a parse 25 incomplete rows |
| Safari fallback | off by default; 5 pages per job, 20 per hour across jobs |
| Resume-fit job | 6 min from when it starts running, fetching included |
| Resume-update job | 8 min from when it starts running: both Claude turns and every build |
| PDF build | 120 s each (60 s of CPU), one at a time; a build job waits at most 6 min for the package cache |
| Compile jobs | 30 per rolling hour (`BRIDGE_APP_COMPILES_PER_HOUR`) |
| Unread jobs | no job is taken while 60 finished jobs have not been read (429) |
| Retained results | 48 MB; beyond it the oldest are dropped early, read ones first |
| Purge | 15 min after a job finishes |
| Request body | 2 MB |
| Statement text | 200,000 characters |
| Terms job | 10 cards, 5 sources each, `current` at most 200,000 characters of JSON |
| Shopping job | 10 min in all, planning included (2 min to choose pages, 4 min to fetch them; pages not yet read after that are skipped) |
| Shopping request | 12 categories, 3 pages per category, `prompt` at most 4,096 characters |
| Shopping pages | 120 requested per rolling hour across every job; a job's remaining pages are skipped once it is used up |
| Assistant request | `question` 2,000 characters, `context` 12,000, `pasted` 8,000 (413 beyond), at most 8 actions in the result |

### Ceilings on model runs

A leaked app token would otherwise spend the owner's Claude account as fast as
the queue drains. `BRIDGE_APP_JOBS_PER_HOUR` (60) and `BRIDGE_APP_JOBS_PER_DAY`
(200) count model runs, not jobs. A job is counted when it is accepted: one run
per card for a terms job, two for a job search and for a shopping job that has
an allowlist, none for `resume-compile` (which has its own ceiling,
`BRIDGE_APP_COMPILES_PER_HOUR`), one for everything else. A retry after
an answer that missed the schema, and the repair turn of a resume-update, are
counted as they run and are never refused. A job that is deleted or fails
before its run stays counted.

A refused job gets 429 and, for example, `this hub's ceiling of 60 model runs
an hour is used up; try again in 12 minutes`. The hub logs one line for each.
There is one app token per hub, so these are that token's ceilings. The count
is in memory: a restart (Heroku restarts a dyno daily, and on every config
change) starts it again, so treat them as a brake, not a bill limit.

Measured on 2026-11-15 with Claude Code 2.1.322 and `sonnet` on a Mac: a
synthetic one-page statement with ten transactions took 18 s, and one card
from a single 0.5 MB T&C PDF took 22-24 s. Both validated on the first
attempt.

Measured on 2026-12-25 with Claude Code 2.1.358 and `sonnet` on a heavily
loaded Mac: a job search that read 6 of 8 proposed pages took 37 to 45 s, and a
parse of a 400-character paste 5 s. A 20,000-character paste was not timed. A
job search shares its slot with terms and shopping jobs, so it can wait in the
queue behind one before its 8 minutes start.

## Privacy

- Jobs, their inputs and their results live in memory only, and a hub
  restart loses them. The input is dropped once the job finishes.
- Statement text goes to the CLI on stdin. It is never in argv, which any
  process on the host can read through `ps`, and the bridge never writes it to
  disk. The transcript is not persisted.
- The log line for a job carries its id, type, input size, duration, attempt
  count, output size and status, never text or results. The CLI's stderr is
  discarded unread, because it can echo its input. The one exception: a failed
  PDF build writes the end of TeX's log (2,000 characters at most) to the hub's
  log, and that may quote lines of the résumé.
- The app masks card numbers and personal details before upload. The
  statement prompt tells Claude to keep them masked.
- A shopping request holds a city, a month, product categories and the
  buyer's constraints and extra prompt: no statement data. They are held in
  memory while the job lives, go to the CLI on stdin, are dropped when it
  finishes, and are never logged (the log line carries the job id, sizes,
  durations, page counts and status). Search terms built from the categories
  do reach the retail sites the hub fetches from, from the hub's address, with
  no cookies or credentials.
- An assistant request holds the owner's question and a digest of the app's
  data, whatever the app chooses to put in it (it masks identifiers to their
  last four characters before upload). It is held in memory while the job lives,
  goes to the CLI on stdin, is dropped when the job finishes and is never
  logged: the log line carries the job id, the section, the sizes of the
  question and the context, the number of allowed kinds, durations, attempts,
  the output size and the status. The answer stays in the job until it is
  deleted or purged. Pasted text is handled like the rest of the request: it goes
  on stdin only, is dropped when the job finishes, and neither it nor its size is
  logged. The app sends it as the owner pasted it, so it may hold details the
  app's digest would have masked.
- A rate job's request holds a lender's name, a benchmark name and public URLs:
  no account data, loan figure or balance. It is held in memory while the job
  lives, the names go to the CLI on stdin, and the log line carries only the job
  id, the number of sources, durations, page counts and status.
- A job search's request holds what the owner is looking for: roles, skills, a
  pay figure, cities, companies to avoid and links already seen. It goes to the
  CLI on stdin, is held in memory while the job lives, is dropped when the job
  finishes and is never logged (the log line carries the job id, counts, sizes,
  durations and status). Job search words and company names chosen from it do
  reach the job sites the hub fetches from, from the hub's address, with no
  cookies or credentials.
- A résumé, its facts and a listing are private and treated like statement
  text: on stdin to the CLI, never in argv or the log, and dropped when the job
  finishes. A build writes the source to a temporary directory, which is removed
  when the build ends. The resulting source and PDF stay in the job until it is
  deleted or purged. A listing link on the allowlist is fetched from the hub's
  address with no cookies.
- A job parse's pasted text is private and is treated like statement text: on
  stdin only, never in argv, on disk or in the log, and dropped when the job
  finishes. The result stays until it is deleted or purged.
- A terms job's request holds no statement data: only source URLs, the
  card's names and the current rule set. The hub fetches sources itself,
  with no cookies or credentials, so with the Safari fallback off (the
  default) only public pages reach Claude.
- With the Safari fallback on, a fallback page loads in the owner's
  logged-in Safari profile with its cookies, and the extension's read may
  refetch it with `credentials: include`. Whatever that page shows a signed-in
  owner (a name, an account banner, an offer tied to their account) goes into
  the card's source text and to Claude. Keep the allowlist to hosts whose
  terms pages are public, or leave the fallback off.
