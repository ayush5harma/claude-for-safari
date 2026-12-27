// The guard that stops Heroku dynos before a prepaid credit runs out. Every
// answer from Heroku here is made up: nothing in this file reaches a network.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const guard = () => import("../hosting/credit-guard.mjs");

const HOUR = 3600 * 1000;
const NOW = new Date("2030-12-27T12:00:00Z");

const credit = (over = {}) => ({ title: "Example education credit", amount: 30000, balance: 26000,
  created_at: "2030-09-01T00:00:00Z", expires_at: "2032-08-31T00:00:00Z", ...over });
const invoice = (over = {}) => ({ period_start: "2030-12-01", period_end: "2030-12-27", charges_total: 0,
  credits_total: -650, total: 0, state: 0, ...over });
const NOVEMBER = invoice({ period_start: "2030-11-01", period_end: "2030-11-30", credits_total: -500, state: 1 });
const web = (over = {}) => ({ type: "web", size: "Basic", quantity: 1, ...over });
const hub = (over = {}) => ({ name: "example-hub", formation: [web()], addons: [], ...over });
const input = (over = {}) => ({ credits: [credit()], invoices: [NOVEMBER, invoice()], apps: [hub()],
  now: NOW, monthlyCents: 1300, marginHours: 48, ...over });
const decide = async (over) => (await guard()).decide(input(over));

// ── decide: healthy ──────────────────────────────────────────────────────────
test("a healthy account is left running", async () => {
  const d = await decide();
  assert.equal(d.stop, false);
  assert.deepEqual(d.reasons, []);
  assert.equal(d.problem, undefined);
  assert.equal(d.facts.usedCents, 650);
  assert.equal(d.facts.balanceCents, 26000);
  assert.equal(d.facts.hourlyCents, 0.97);
  assert.equal(d.facts.marginCents, 46.56);
});

// ── Rule 1: no usable credit ─────────────────────────────────────────────────
test("no credit listed stops", async () => {
  const d = await decide({ credits: [] });
  assert.equal(d.stop, true);
  assert.equal(d.reasons.length, 1);
  assert.match(d.reasons[0], /no usable credit/);
});

test("an expired credit stops, to the instant of expiry", async () => {
  for (const expires_at of ["2030-01-01T00:00:00Z", NOW.toISOString()]) {
    const d = await decide({ credits: [credit({ expires_at })] });
    assert.equal(d.stop, true, expires_at);
    assert.equal(d.reasons.length, 1);
    assert.match(d.reasons[0], /no usable credit/);
  }
});

test("a spent balance stops", async () => {
  const d = await decide({ credits: [credit({ balance: 0 })] });
  assert.equal(d.stop, true);
  assert.match(d.reasons.join(), /no usable credit/);
});

test("of two credits the expired one counts for nothing", async () => {
  const gone = credit({ balance: 9999, expires_at: "2030-01-01T00:00:00Z" });
  const ok = await decide({ credits: [gone, credit()] });
  assert.equal(ok.stop, false);
  assert.equal(ok.facts.balanceCents, 26000);
  assert.equal((await decide({ credits: [gone, credit({ balance: 0 })] })).stop, true);
});

test("a title match leaves other credits out, whatever the case", async () => {
  const other = credit({ title: "Goodwill refund", balance: 500 });
  const d = await decide({ credits: [credit(), other], titleMatch: "education" });
  assert.equal(d.stop, false);
  assert.equal(d.facts.balanceCents, 26000);
  const none = await decide({ credits: [other], titleMatch: "education" });
  assert.equal(none.stop, true);
  assert.match(none.reasons.join(), /no usable credit/);
});

// ── Rule 2: the card is owed ─────────────────────────────────────────────────
test("an open month that owes the card stops", async () => {
  for (const owed of [{ total: 1 }, { charges_total: 1 }]) {
    const d = await decide({ invoices: [NOVEMBER, invoice(owed)] });
    assert.equal(d.stop, true, JSON.stringify(owed));
    assert.equal(d.reasons.length, 1);
    assert.match(d.reasons[0], /card/);
  }
});

test("the open month is the latest period, in any order", async () => {
  const d = await decide({ invoices: [invoice(), { ...NOVEMBER, total: 900 }] });
  assert.equal(d.stop, false);
  assert.equal(d.facts.usedCents, 650);
});

// ── Rule 3: the month's headroom ─────────────────────────────────────────────
test("the month stops when less than the margin is left, not at it", async () => {
  // 100 h of one Basic dyno is 97 cents.
  const at = await decide({ marginHours: 100, invoices: [invoice({ credits_total: -(1300 - 97) })] });
  assert.equal(at.stop, false);
  const over = await decide({ marginHours: 100, invoices: [invoice({ credits_total: -(1300 - 96) })] });
  assert.equal(over.stop, true);
  assert.equal(over.reasons.length, 1);
  assert.match(over.reasons[0], /month/);
});

test("the margin grows with every dyno running", async () => {
  const apps = [hub({ formation: [web({ size: "Standard-2X", quantity: 2 }), web({ type: "worker", size: "standard-1x" })] }),
    hub({ name: "example-two", formation: [web({ size: "Eco" }), web({ type: "worker", quantity: 0, size: "Standard-2X" })] })];
  const d = await decide({ apps });
  assert.equal(d.facts.hourlyCents, 17.35);
  assert.equal(d.facts.marginCents, 832.8);
  assert.equal(d.stop, true);
  assert.match(d.reasons.join(), /month/);
});

test("with nothing running a nearly used month is not a stop", async () => {
  const d = await decide({ apps: [hub({ formation: [web({ quantity: 0 })] })], invoices: [invoice({ credits_total: -1300 })] });
  assert.equal(d.stop, false);
  assert.equal(d.facts.marginCents, 0);
});

// ── Rule 4: the balance's headroom ───────────────────────────────────────────
test("the balance stops when it is under the margin, without taking the month off twice", async () => {
  const at = await decide({ marginHours: 100, credits: [credit({ balance: 97 })] });
  assert.equal(at.stop, false);
  const under = await decide({ marginHours: 100, credits: [credit({ balance: 96 })] });
  assert.equal(under.stop, true);
  assert.equal(under.reasons.length, 1);
  assert.match(under.reasons[0], /balance/);
});

test("money in a credit that ends within the margin is not headroom", async () => {
  const ending = credit({ balance: 20000, expires_at: new Date(NOW.getTime() + 10 * HOUR).toISOString() });
  const d = await decide({ credits: [ending, credit({ balance: 30 })] });
  assert.equal(d.stop, true);
  assert.match(d.reasons.join(), /balance/);
});

// ── Rule 5: the credit's end ─────────────────────────────────────────────────
test("a credit that ends within the margin stops, to the exact hour", async () => {
  const ends = (ms) => [credit({ expires_at: new Date(NOW.getTime() + ms).toISOString() })];
  const at = await decide({ credits: ends(48 * HOUR) });
  assert.equal(at.stop, true);
  assert.equal(at.reasons.length, 1);
  assert.match(at.reasons[0], /ends/);
  assert.equal((await decide({ credits: ends(48 * HOUR + 1000) })).stop, false);
});

// ── The month boundary ───────────────────────────────────────────────────────
test("in the first three days a month with no invoice yet is no usage, not a problem", async () => {
  const last = { ...NOVEMBER, total: 0, credits_total: -1300 };
  for (const now of ["2030-12-01T00:00:00Z", "2030-12-04T00:00:00Z"]) {
    const d = await decide({ now: new Date(now), invoices: [last] });
    assert.equal(d.stop, false, now);
    assert.equal(d.problem, undefined, now);
    assert.equal(d.facts.usedCents, 0);
  }
});

test("after three days a missing invoice is a problem and not a stop", async () => {
  const d = await decide({ now: new Date("2030-12-04T00:00:01Z"), invoices: [NOVEMBER] });
  assert.equal(d.stop, false);
  assert.match(d.problem, /invoice/);
});

// ── Dyno sizes and add-ons ───────────────────────────────────────────────────
test("an unknown dyno size costs as much as the dearest known one, and is named", async () => {
  const d = await decide({ apps: [hub({ formation: [web({ size: "Mystery-9X" })] })] });
  assert.equal(d.facts.hourlyCents, 6.94);
  assert.deepEqual(d.facts.unknownSizes, ["Mystery-9X"]);
  assert.equal(d.problem, undefined);
});

test("an add-on is listed as not counted and changes no verdict", async () => {
  const d = await decide({ apps: [hub({ addons: [{ name: "example-db", plan: { name: "example-postgres:mini" } }] })] });
  assert.equal(d.stop, false);
  assert.deepEqual(d.facts.addons, ["example-hub: example-db (example-postgres:mini)"]);
});

// ── Data that cannot be trusted ──────────────────────────────────────────────
const UNREADABLE = {
  "credits not a list": { credits: null },
  "a balance missing": { credits: [credit({ balance: undefined })] },
  "a balance that is text": { credits: [credit({ balance: "0" })] },
  "a balance missing beside a spent one": { credits: [credit({ balance: 0 }), credit({ balance: null })] },
  "an expiry that is no date": { credits: [credit({ expires_at: "soon" })] },
  "a title missing while matching titles": { credits: [credit({ title: undefined })], titleMatch: "education" },
  "invoices not a list": { invoices: { id: "rate_limit" } },
  "a period missing": { invoices: [invoice({ period_start: undefined })] },
  "a total missing": { invoices: [invoice({ total: undefined })] },
  "charges missing": { invoices: [invoice({ charges_total: null })] },
  "credits used missing": { invoices: [invoice({ credits_total: undefined })] },
  "credits used positive": { invoices: [invoice({ credits_total: 5 })] },
  "apps not a list": { apps: null },
  "a formation not a list": { apps: [hub({ formation: null })] },
  "a quantity missing": { apps: [hub({ formation: [web({ quantity: undefined })] })] },
  "a size missing": { apps: [hub({ formation: [web({ size: undefined })] })] },
  "a type missing": { apps: [hub({ formation: [web({ type: undefined })] })] },
  "add-ons not a list": { apps: [hub({ addons: null })] },
};
for (const [what, over] of Object.entries(UNREADABLE)) {
  test("unreadable data is reported and never stops: " + what, async () => {
    const d = await decide(over);
    assert.equal(d.stop, false);
    assert.ok(d.problem, "a problem is named");
  });
}

test("a rule that holds on readable data still stops beside unreadable data", async () => {
  const d = await decide({ credits: [], invoices: null });
  assert.equal(d.stop, true);
  assert.ok(d.problem);
});

// ── The command, against a stand-in for Heroku ───────────────────────────────
const TOKEN = "made-up-token-0123456789abcdef";
const API = "https://api.heroku.com";

const reply = (status, body, headers = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

/**
 * An account in memory. `answer(method, path, call)` may return a Response (or
 * throw) to stand in for one request; otherwise the state answers.
 */
function heroku({ answer, ...over } = {}) {
  const state = structuredClone({ credits: [credit()], invoices: [NOVEMBER, invoice()], apps: [hub()], ...over });
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url), method = init.method || "GET", path = u.pathname;
    const call = { method, path, url, init, body: init.body && JSON.parse(init.body) };
    calls.push(call);
    const own = answer && (await answer(method, path, call));
    if (own) return own;
    if (path === "/account/credits") return reply(200, state.credits);
    if (path === "/account/invoices") return reply(200, state.invoices);
    if (path === "/apps") return reply(200, state.apps.map((a) => ({ name: a.name })));
    const [, , name, kind, type] = path.split("/");
    const app = state.apps.find((a) => a.name === name);
    if (method === "PATCH") {
      const f = app.formation.find((p) => p.type === type);
      f.quantity = call.body.quantity;
      return reply(200, f);
    }
    return reply(200, kind === "addons" ? app.addons : app.formation);
  };
  const patches = () => calls.filter((c) => c.method === "PATCH");
  return { fetch, calls, patches, state };
}

async function command(fake, { argv = [], env = {}, now = NOW } = {}) {
  const lines = [];
  const code = await (await guard()).main({ argv, env: { HEROKU_GUARD_TOKEN: TOKEN, ...env }, fetch: fake.fetch,
    now: () => now, write: (line) => lines.push(line) });
  const out = lines.join("\n");
  assert.ok(!out.includes(TOKEN), "the token is in the output");
  return { code, out };
}
const SPENT = { credits: [credit({ balance: 0 })] };
const two = () => [hub({ formation: [web(), web({ type: "worker", quantity: 2 }), web({ type: "clock", quantity: 0 })] }),
  hub({ name: "example-two" })];

test("a healthy account is reported, changed in nothing, and exits 0", async () => {
  const fake = heroku();
  const { code, out } = await command(fake);
  assert.equal(code, 0);
  assert.match(out, /^OK$/m);
  assert.match(out, /26000/);
  assert.match(out, /example-hub web 1 x Basic/);
  assert.equal(fake.patches().length, 0);
  assert.deepEqual(fake.calls.map((c) => c.path).sort(), ["/account/credits", "/account/invoices", "/apps",
    "/apps/example-hub/addons", "/apps/example-hub/formation"]);
  for (const { url, init } of fake.calls) {
    assert.ok(url.startsWith(API + "/"), url);
    assert.equal(init.headers.Accept, "application/vnd.heroku+json; version=3");
    assert.equal(init.headers.Authorization, "Bearer " + TOKEN);
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("a dry run says it would stop, changes nothing and exits 2", async () => {
  const fake = heroku(SPENT);
  const { code, out } = await command(fake, { argv: ["--dry-run"] });
  assert.equal(code, 2);
  assert.match(out, /STOP/);
  assert.match(out, /dry run/i);
  assert.equal(fake.patches().length, 0);
});

test("a stop scales every running process type to 0, confirms it and exits 2", async () => {
  const fake = heroku({ ...SPENT, apps: two() });
  const { code, out } = await command(fake);
  assert.equal(code, 2);
  assert.deepEqual(fake.patches().map((c) => [c.path, c.body]), [
    ["/apps/example-hub/formation/web", { quantity: 0 }],
    ["/apps/example-hub/formation/worker", { quantity: 0 }],
    ["/apps/example-two/formation/web", { quantity: 0 }]]);
  assert.equal(fake.calls.at(-1).method, "GET", "the formations are read again after the last change");
  assert.match(out, /stopped example-hub web, example-hub worker, example-two web/);
});

test("a failed scale-down exits 3, after trying the rest", async () => {
  const fake = heroku({ ...SPENT, apps: two(),
    answer: (method, path) => method === "PATCH" && path === "/apps/example-hub/formation/web" && reply(422, { id: "no" }) });
  const { code, out } = await command(fake);
  assert.equal(code, 3);
  assert.equal(fake.patches().length, 3);
  assert.match(out, /NOT STOPPED.*example-hub web/);
});

test("a change that was accepted but did not take exits 3", async () => {
  const fake = heroku({ ...SPENT, answer: (method) => method === "PATCH" && reply(200, {}) });
  const { code, out } = await command(fake);
  assert.equal(code, 3);
  assert.match(out, /NOT STOPPED.*example-hub web/);
});

test("add-ons left after a stop exit 3 and are said in capitals", async () => {
  const fake = heroku({ ...SPENT, apps: [hub({ addons: [{ name: "example-db", plan: { name: "example-postgres:mini" } }] })] });
  const { code, out } = await command(fake);
  assert.equal(code, 3);
  assert.equal(fake.patches().length, 1);
  assert.match(out, /ADD-ONS REMAIN AND KEEP COSTING/);
});

test("unreadable data exits 4 and changes nothing", async () => {
  const fake = heroku({ invoices: [NOVEMBER] });
  const { code, out } = await command(fake);
  assert.equal(code, 4);
  assert.match(out, /PROBLEM: .*invoice/);
  assert.equal(fake.patches().length, 0);
});

test("no token exits 5 without a request", async () => {
  const fake = heroku();
  for (const HEROKU_GUARD_TOKEN of [undefined, "", "  "]) {
    const { code, out } = await command(fake, { env: { HEROKU_GUARD_TOKEN } });
    assert.equal(code, 5);
    assert.match(out, /HEROKU_GUARD_TOKEN/);
  }
  assert.equal(fake.calls.length, 0);
});

test("a token that cannot be a header is refused without being shown", async () => {
  const fake = heroku();
  const lines = [];
  const code = await (await guard()).main({ argv: [], env: { HEROKU_GUARD_TOKEN: "made-up\nsecond-line" },
    fetch: fake.fetch, now: () => NOW, write: (l) => lines.push(l) });
  assert.equal(code, 5);
  assert.ok(!/made-up|second-line/.test(lines.join()));
  assert.equal(fake.calls.length, 0);
});

test("a refused token exits 5 and never shows, even when the answer repeats it", async () => {
  for (const status of [401, 403]) {
    const fake = heroku({ answer: () => reply(status, { id: "unauthorized", message: "bad token " + TOKEN }) });
    const { code, out } = await command(fake);
    assert.equal(code, 5, String(status));
    assert.match(out, new RegExp(String(status)));
    assert.equal(fake.patches().length, 0);
  }
});

test("a token refused only at the scale-down exits 3", async () => {
  const fake = heroku({ ...SPENT, answer: (method) => method === "PATCH" && reply(403, { id: "forbidden" }) });
  assert.equal((await command(fake)).code, 3);
});

test("a token echoed in a name is still not printed", async () => {
  const fake = heroku({ apps: [hub({ addons: [{ name: TOKEN, plan: { name: "x" } }] })] });
  const { out } = await command(fake);
  assert.match(out, /\[redacted\]/);
});

test("a 5xx or a network error is tried once more", async () => {
  for (const fail of [() => reply(503), () => { throw new TypeError("fetch failed " + TOKEN); }]) {
    let failed = false;
    const fake = heroku({ answer: (method, path) => path === "/account/credits" && !failed && (failed = true) && fail() });
    assert.equal((await command(fake)).code, 0);
    assert.equal(fake.calls.filter((c) => c.path === "/account/credits").length, 2);
  }
});

test("a read that fails twice is a data problem, not a stop", async () => {
  for (const path of ["/account/credits", "/account/invoices", "/apps", "/apps/example-hub/formation"]) {
    const fake = heroku({ answer: (method, p) => { if (p === path) throw new TypeError("fetch failed " + TOKEN); } });
    const { code, out } = await command(fake);
    assert.equal(code, 4, path);
    assert.ok(out.includes(path), out);
    assert.equal(fake.calls.filter((c) => c.path === path).length, 2);
    assert.equal(fake.patches().length, 0);
  }
});

test("a stop still goes ahead beside a failed read, and exits 3 if it cannot be confirmed", async () => {
  const fake = heroku({ ...SPENT, apps: two(), answer: (m, p) => p === "/apps/example-two/formation" && reply(404) });
  const { code } = await command(fake);
  assert.equal(code, 3);
  assert.equal(fake.patches().length, 2);
  const blind = heroku({ ...SPENT, answer: (m, p) => p === "/apps" && reply(500) });
  assert.equal((await command(blind)).code, 3);
  const bills = heroku({ ...SPENT, answer: (m, p) => p === "/account/invoices" && reply(500) });
  assert.equal((await command(bills)).code, 2);
});

test("a redirect is not followed", async () => {
  const fake = heroku({ answer: (m, p) => p === "/account/credits" && reply(302, undefined, { location: "https://elsewhere.example/" }) });
  assert.equal((await command(fake)).code, 4);
  assert.ok(fake.calls.every((c) => c.url.startsWith(API + "/")));
});

test("a list in pages is read to its end", async () => {
  const fake = heroku({ answer: (m, p, call) => {
    if (p !== "/account/invoices") return;
    if (!call.init.headers.Range) return reply(206, [NOVEMBER], { "next-range": "id ]abc..; max=200" });
    assert.equal(call.init.headers.Range, "id ]abc..; max=200");
    return reply(200, [invoice({ total: 5 })]);
  } });
  const { code, out } = await command(fake, { argv: ["--dry-run"] });
  assert.equal(code, 2);
  assert.match(out, /card/);
});

test("the settings come from the environment, and an empty one is the default", async () => {
  const low = await command(heroku(), { env: { CREDIT_MONTHLY_CENTS: "600", CREDIT_MARGIN_HOURS: "48" }, argv: ["--dry-run"] });
  assert.equal(low.code, 2);
  const blank = await command(heroku(), { env: { CREDIT_MONTHLY_CENTS: "", CREDIT_MARGIN_HOURS: "", CREDIT_TITLE_MATCH: "" } });
  assert.equal(blank.code, 0);
  const none = await command(heroku(), { env: { CREDIT_TITLE_MATCH: "no such offer" }, argv: ["--dry-run"] });
  assert.equal(none.code, 2);
});

test("a setting that is not a number, or an unknown argument, changes nothing", async () => {
  const fake = heroku(SPENT);
  for (const opts of [{ env: { CREDIT_MONTHLY_CENTS: "13 dollars" } }, { env: { CREDIT_MARGIN_HOURS: "-1" } },
    { argv: ["--dryrun"] }, { argv: ["--dry-run", "extra"] }]) {
    assert.equal((await command(fake, opts)).code, 4, JSON.stringify(opts));
  }
  assert.equal(fake.calls.length, 0);
});

test("run as a script without a token, it exits 5", () => {
  const { spawnSync } = require("node:child_process");
  const path = require("node:path");
  const env = { ...process.env };
  delete env.HEROKU_GUARD_TOKEN;
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "hosting", "credit-guard.mjs"), "--dry-run"],
    { env, encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 5);
  assert.match(r.stdout, /HEROKU_GUARD_TOKEN/);
});

test("an app that could not be read at first is read again and stopped", async () => {
  let fails = 2;
  const fake = heroku({ ...SPENT,
    answer: (m, p) => m === "GET" && p === "/apps/example-hub/formation" && fails-- > 0 && reply(500) });
  const { code, out } = await command(fake);
  assert.equal(fake.patches().length, 1);
  assert.equal(fake.state.apps[0].formation[0].quantity, 0);
  assert.equal(code, 2);
  assert.match(out, /stopped example-hub web/);
});

// The job that holds the token: nothing in it may move under a tag, and it runs
// on a Node line that still gets security fixes.
test("the example workflow pins its actions to commits and runs a supported Node", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const workflow = fs.readFileSync(path.join(__dirname, "..", "hosting", "credit-guard.workflow.example.yml"), "utf8");
  const used = [...workflow.matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)].map((m) => m[1]);
  assert.equal(used.length, 2);
  for (const action of used) assert.match(action, /^actions\/[a-z-]+@[0-9a-f]{40} # v4$/);
  assert.match(workflow, /^\s*node-version: 22$/m);
});
