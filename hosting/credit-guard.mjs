#!/usr/bin/env node
// Stops the Heroku dynos before a prepaid credit runs out, so that the card on
// the account is not charged. Heroku has no spending limit of its own for them.
// HOSTING.md, "Staying inside a prepaid credit".
//
//   HEROKU_GUARD_TOKEN=... node hosting/credit-guard.mjs [--dry-run]
//
// The shapes of the responses, measured 2026-12-27; amounts are in cents:
//   - /account/credits gives `balance` already net of this month's usage
//     (a 30000 credit with 4000 used in all shows 26000);
//   - /account/invoices has the open month as the latest `period_start`, its
//     `credits_total` negative: the usage the credit has covered so far.
//     `total` above 0 is money the card owes. Refreshed about nightly.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const API = "https://api.heroku.com";
const TIMEOUT_MS = 20000;
// A bound on following Next-Range, far above what one account can list.
const MAX_PAGES = 50;
const HOUR_MS = 3600 * 1000;
// A new month's invoice may not exist yet; after this long it should.
const INVOICE_GRACE_MS = 3 * 24 * HOUR_MS;

// Cents per dyno-hour from Heroku's published prices, taken 2026-12-27; check
// when prices change. Basic is 0.97 up to a 700 a month cap. Eco is a flat
// plan, so an extra hour costs nothing.
const HOURLY_CENTS = { eco: 0, basic: 0.97, "standard-1x": 3.47, "standard-2x": 6.94 };
const DEAREST_CENTS = Math.max(...Object.values(HOURLY_CENTS));

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const isText = (v) => typeof v === "string" && v !== "";
// Sums of hundredths, so that float noise does not decide a boundary.
const round = (v) => Math.round(v * 100) / 100;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/** What the running dynos cost, and the add-ons that cannot be costed. */
function readApps(apps, problems) {
  const out = { running: [], hourlyCents: 0, unknownSizes: [], addons: [] };
  if (!Array.isArray(apps)) {
    problems.push("the list of apps is unreadable");
    return out;
  }
  for (const app of apps) {
    const name = isText(app?.name) ? app.name : "(unnamed app)";
    if (!isText(app?.name)) problems.push("an app has no name");
    if (!Array.isArray(app?.formation)) problems.push("the formation of " + name + " is unreadable");
    for (const f of Array.isArray(app?.formation) ? app.formation : []) {
      if (!isText(f?.type) || !isText(f?.size) || !isNumber(f?.quantity) || f.quantity < 0) {
        problems.push("a process type of " + name + " lacks a type, size or quantity");
        continue;
      }
      if (f.quantity === 0) continue;
      let each = HOURLY_CENTS[f.size.toLowerCase()];
      if (each === undefined) {
        each = DEAREST_CENTS;
        if (!out.unknownSizes.includes(f.size)) out.unknownSizes.push(f.size);
      }
      out.running.push({ app: name, type: f.type, size: f.size, quantity: f.quantity, hourlyCents: each });
      out.hourlyCents = round(out.hourlyCents + each * f.quantity);
    }
    if (!Array.isArray(app?.addons)) problems.push("the add-ons of " + name + " are unreadable");
    for (const a of Array.isArray(app?.addons) ? app.addons : []) {
      out.addons.push(name + ": " + (a?.name || "(unnamed)") + " (" + (a?.plan?.name || "unknown plan") + ")");
    }
  }
  return out;
}

/**
 * The credits that count. `usable` is null when they cannot be read in full:
 * a total with a hole in it must not pass for a spent credit.
 */
function readCredits(credits, titleMatch, nowMs, problems) {
  if (!Array.isArray(credits)) {
    problems.push("the list of credits is unreadable");
    return { listed: 0, usable: null };
  }
  const usable = [];
  let whole = true;
  for (const c of credits) {
    if (titleMatch) {
      if (typeof c?.title !== "string") {
        problems.push("a credit has no title to match");
        whole = false;
        continue;
      }
      if (!c.title.toLowerCase().includes(titleMatch.toLowerCase())) continue;
    }
    const endsMs = Date.parse(c?.expires_at);
    if (Number.isNaN(endsMs)) {
      problems.push("a credit has no readable expires_at");
      whole = false;
    } else if (endsMs > nowMs) {
      if (!isNumber(c.balance)) {
        problems.push("a credit has no readable balance");
        whole = false;
      } else if (c.balance > 0) {
        usable.push({ balance: c.balance, endsMs });
      }
    }
  }
  return { listed: credits.length, usable: whole ? usable : null };
}

/** The open month's figures; a value that cannot be read is null. */
function readBill(invoices, nowMs, problems) {
  const month = new Date(nowMs).toISOString().slice(0, 7);
  const bill = { month, usedCents: null, totalCents: null, chargesCents: null };
  if (!Array.isArray(invoices)) {
    problems.push("the list of invoices is unreadable");
    return bill;
  }
  let latest = null;
  for (const i of invoices) {
    if (!isText(i?.period_start) || !/^\d{4}-\d{2}-\d{2}/.test(i.period_start)) problems.push("an invoice has no readable period_start");
    else if (!latest || i.period_start > latest.period_start) latest = i;
  }
  if (!latest || latest.period_start.slice(0, 7) < month) {
    if (nowMs - Date.parse(month + "-01T00:00:00Z") > INVOICE_GRACE_MS) problems.push("no invoice for " + month + " yet");
    else bill.usedCents = 0;
    return bill;
  }
  if (isNumber(latest.credits_total) && latest.credits_total <= 0) bill.usedCents = -latest.credits_total || 0;
  else problems.push("the open invoice has no readable credits_total");
  if (isNumber(latest.total)) bill.totalCents = latest.total;
  else problems.push("the open invoice has no readable total");
  if (isNumber(latest.charges_total)) bill.chargesCents = latest.charges_total;
  else problems.push("the open invoice has no readable charges_total");
  return bill;
}

/**
 * Whether to stop everything. No network. Each rule runs only on figures that
 * could be read, so unreadable data names a `problem` and never stops by
 * itself, while a rule that plainly holds still does.
 *
 * @returns {{stop: boolean, reasons: string[], facts: object, problem?: string}}
 */
export function decide({ credits, invoices, apps, now, monthlyCents, marginHours, titleMatch = "" }) {
  const nowMs = new Date(now).getTime();
  const problems = [], reasons = [];
  const running = readApps(apps, problems);
  const { listed, usable } = readCredits(credits, titleMatch, nowMs, problems);
  const bill = readBill(invoices, nowMs, problems);
  // What could be spent before the next usage figure arrives. Unreadable
  // dynos only make this smaller, so a rule that holds with it truly holds.
  const marginCents = round(marginHours * running.hourlyCents);
  const facts = { ...running, ...bill, monthlyCents, marginHours, marginCents, creditsListed: listed,
    creditsUsable: null, balanceCents: null, creditEnds: null };

  if (bill.totalCents > 0 || bill.chargesCents > 0) reasons.push("the open month's bill already charges the card");
  if (bill.usedCents !== null && monthlyCents - bill.usedCents < marginCents) {
    reasons.push("the month has " + round(monthlyCents - bill.usedCents) + " cents left, under the margin of " + marginCents);
  }
  if (usable) {
    const sum = (list) => list.reduce((n, c) => n + c.balance, 0);
    facts.creditsUsable = usable.length;
    facts.balanceCents = sum(usable);
    if (!usable.length) {
      reasons.push("no usable credit: none that is unexpired and has a balance");
    } else {
      facts.creditEnds = day(Math.max(...usable.map((c) => c.endsMs)));
      // Money in a credit about to end will not be there to spend.
      const lasting = usable.filter((c) => c.endsMs - nowMs > marginHours * HOUR_MS);
      if (!lasting.length) reasons.push("the credit ends " + facts.creditEnds + ", within " + marginHours + " hours");
      else if (sum(lasting) < marginCents) {
        reasons.push("the credit balance of " + sum(lasting) + " cents is under the margin of " + marginCents);
      }
    }
  }
  return { stop: reasons.length > 0, reasons, facts, ...(problems.length && { problem: problems.join("; ") }) };
}

/** A request Heroku did not answer well. The message carries no header or body. */
class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** One token, one host. 5xx and network errors get a second try. */
function client(fetch, token) {
  return async (method, path, body, range) => {
    const what = method + " " + path;
    for (let attempt = 1; ; attempt++) {
      let res, data;
      try {
        res = await fetch(API + path, {
          method,
          // Never follow: a redirect could carry the token to another host.
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { Accept: "application/vnd.heroku+json; version=3", Authorization: "Bearer " + token,
            ...(body && { "Content-Type": "application/json" }), ...(range && { Range: range }) },
          ...(body && { body: JSON.stringify(body) }),
        });
        if (res.ok) data = await res.json();
      } catch (err) {
        if (attempt < 2) continue;
        // The name only: a fetch error's message can quote the request.
        throw new ApiError(what + ": no readable answer (" + err.name + ")", 0);
      }
      if (res.status >= 500 && attempt < 2) continue;
      if (!res.ok) throw new ApiError(what + ": HTTP " + res.status, res.status);
      return { data, next: res.status === 206 ? res.headers.get("next-range") : null };
    }
  };
}

/** A whole list, page by page. Anything but a list is returned as it came. */
async function readList(api, path) {
  let all = [], range = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, next } = await api("GET", path, undefined, range);
    if (!Array.isArray(data)) return data;
    all = all.concat(data);
    if (!next) return all;
    range = next;
  }
  throw new ApiError("GET " + path + ": more pages than expected", 0);
}

/**
 * The five reads. A failed one is null and noted, so the rules that do not
 * need it still run. Throws when the token itself is refused.
 */
async function readAccount(api) {
  const failures = [];
  const read = async (path, refusals) => {
    try {
      return await readList(api, path);
    } catch (err) {
      if (!(err instanceof ApiError) || refusals.includes(err.status)) throw err;
      failures.push(err.message);
      return null;
    }
  };
  // On one app a 403 can be that app's own restriction; on the account it cannot.
  const account = (path) => read(path, [401, 403]);
  const app = (name, kind) => read("/apps/" + encodeURIComponent(name) + "/" + kind, [401]);
  const credits = await account("/account/credits");
  const invoices = await account("/account/invoices");
  const list = await account("/apps");
  let apps = null;
  if (Array.isArray(list)) {
    apps = [];
    for (const a of list) {
      const name = a?.name;
      apps.push(isText(name)
        ? { name, formation: await app(name, "formation"), addons: await app(name, "addons") }
        : { name, formation: null, addons: null });
    }
  }
  return { credits, invoices, apps, failures };
}

const label = (p) => p.app + " " + p.type;
/** Every process type not known to be at 0. */
const notAtZero = (app, formation) => formation.filter((f) => f?.quantity !== 0)
  .map((f) => ({ app, type: isText(f?.type) ? f.type : null }));

/**
 * Scale everything to 0 and read it back: only a formation seen at 0 counts.
 * @returns {Promise<boolean>} whether every dyno is confirmed stopped
 */
async function stopAll(api, apps, say) {
  const formationOf = async (name) => {
    try {
      return isText(name) ? await readList(api, "/apps/" + encodeURIComponent(name) + "/formation") : null;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      say(err.message);
      return null;
    }
  };
  const targets = [];
  for (const a of apps || []) {
    // One that could not be read a moment ago may be readable now.
    const formation = Array.isArray(a.formation) ? a.formation : await formationOf(a.name);
    if (Array.isArray(formation)) targets.push(...notAtZero(a.name, formation));
  }
  for (const t of targets.filter((t) => t.type)) {
    try {
      await api("PATCH", "/apps/" + encodeURIComponent(t.app) + "/formation/" + encodeURIComponent(t.type), { quantity: 0 });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      say(err.message);
    }
  }
  const left = [], unread = apps ? [] : ["the list of apps"];
  for (const a of apps || []) {
    const formation = await formationOf(a.name);
    if (Array.isArray(formation)) left.push(...notAtZero(a.name, formation));
    else unread.push(a.name || "(unnamed app)");
  }
  const still = new Set(left.map(label));
  const stopped = targets.filter((t) => !still.has(label(t)) && !unread.includes(t.app)).map(label);
  say(stopped.length ? "stopped " + stopped.join(", ") : "stopped nothing: no process type was seen to stop");
  if (left.length) say("NOT STOPPED: " + left.map(label).join(", "));
  if (unread.length) say("NOT CONFIRMED STOPPED: " + unread.join(", "));
  return !left.length && !unread.length;
}

function report(facts, say) {
  const known = (v) => (v === null ? "unknown" : v);
  say("credit: " + known(facts.balanceCents) + " cents on " + known(facts.creditsUsable) + " usable of " +
    facts.creditsListed + " listed, ends " + known(facts.creditEnds));
  say("month " + facts.month + ": " + known(facts.usedCents) + " of " + facts.monthlyCents +
    " cents used, bill total " + known(facts.totalCents));
  for (const r of facts.running) {
    say("running: " + label(r) + " " + r.quantity + " x " + r.size + " (" + r.hourlyCents + " cents an hour each)");
  }
  if (!facts.running.length) say("running: nothing seen");
  say("margin: " + facts.marginHours + " h x " + facts.hourlyCents + " cents = " + facts.marginCents + " cents");
  if (facts.unknownSizes.length) say("unknown dyno size, costed as the dearest known: " + facts.unknownSizes.join(", "));
  for (const a of facts.addons) say("add-on not counted: " + a);
}

/** The environment's settings; an empty value is an unset one. */
function settings(env) {
  const number = (name, fallback) => {
    const raw = (env[name] || "").trim();
    const value = raw ? Number(raw) : fallback;
    // NaN would make every comparison false, and so never stop anything.
    if (!Number.isFinite(value) || value < 0) throw new RangeError(name + " must be a number, 0 or more");
    return value;
  };
  return { monthlyCents: number("CREDIT_MONTHLY_CENTS", 1300), marginHours: number("CREDIT_MARGIN_HOURS", 48),
    titleMatch: env.CREDIT_TITLE_MATCH || "" };
}

/**
 * The command. Exit codes: 0 ok; 2 STOP, everything stopped (or would be, in a
 * dry run); 3 STOP, but something may still cost; 4 a setting or data problem,
 * nothing changed; 5 no token, or Heroku refused it.
 */
export async function main({ argv = process.argv.slice(2), env = process.env, fetch = globalThis.fetch,
  now = () => new Date(), write = console.log } = {}) {
  // Neither an argument nor a value is echoed: a token pasted in the wrong
  // place must not reach a log.
  if (argv.some((a) => a !== "--dry-run")) {
    write("PROBLEM: unknown argument; the only one is --dry-run. Nothing was read.");
    return 4;
  }
  const dryRun = argv.length > 0;
  let config;
  try {
    config = settings(env);
  } catch (err) {
    write("PROBLEM: " + err.message + ". Nothing was read.");
    return 4;
  }
  const token = (env.HEROKU_GUARD_TOKEN || "").trim();
  if (!/^[\x21-\x7e]+$/.test(token)) {
    write("HEROKU_GUARD_TOKEN is not set, or is not one line of printable characters. Nothing was read.");
    return 5;
  }
  // Names come from the API, so every line is scrubbed on its way out.
  const say = (line) => write(String(line).split(token).join("[redacted]"));
  try {
    const api = client(fetch, token);
    const { failures, ...account } = await readAccount(api);
    const at = now();
    const { stop, reasons, facts, problem } = decide({ ...account, ...config, now: at });
    const problems = [...failures, ...(problem ? [problem] : [])].join("; ");
    say("Heroku credit guard, " + at.toISOString() + (dryRun ? " (dry run)" : ""));
    report(facts, say);
    if (problems) say("PROBLEM: " + problems);
    if (!stop) {
      say(problems ? "NOT STOPPING on data that cannot be trusted; check the account" : "OK");
      return problems ? 4 : 0;
    }
    say("STOP");
    for (const reason of reasons) say("  - " + reason);
    let confirmed = Boolean(account.apps) && account.apps.every((a) => Array.isArray(a.formation) && Array.isArray(a.addons));
    if (dryRun) {
      const targets = facts.running.map(label);
      say("dry run: would stop " + (targets.join(", ") || "nothing, none seen running") + "; nothing changed");
    } else {
      // The reads before the change may have failed where the read back did not.
      const addonsRead = Boolean(account.apps) && account.apps.every((a) => Array.isArray(a.addons));
      confirmed = (await stopAll(api, account.apps, say)) && addonsRead;
    }
    if (facts.addons.length) say("ADD-ONS REMAIN AND KEEP COSTING: " + facts.addons.join(", "));
    return confirmed && !facts.addons.length ? 2 : 3;
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      say("Heroku refused the token. " + err.message + ". Nothing was changed.");
      return 5;
    }
    say("PROBLEM: the guard failed (" + err.name + ")");
    return 4;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
