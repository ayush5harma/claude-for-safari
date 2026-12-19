// claude_safari_cookies_export (0.45): a session export for a local tool that
// needs the signed-in cookies of a few Google hosts (google-photos-mcp reads a
// Netscape cookies.txt). The extension reads them with browser.cookies, only
// for the allowlisted hosts and only for a loopback hub; the MCP child writes
// them to a 0600 file under ~/.local/state and answers with names and counts,
// never a value, so a login never lands in a model's transcript.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "..", "extension");
const SCRIPTS = require(path.join(EXT, "manifest.json")).background.scripts;
const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const {
  TOOLS, COOKIE_EXPORT_DOMAINS, cookiesToNetscape, resolveCookieOut, writeCookieFile,
  cookieExportRefusal, finishCookieExport,
} = require("../bridge/claude-safari-bridge.js");

const JAR = [
  { domain: ".google.com", hostOnly: false, path: "/", secure: true, httpOnly: true, expirationDate: 1900000000.5, name: "__Secure-1PSID", value: "v1" },
  { domain: ".google.com", hostOnly: false, path: "/", secure: false, httpOnly: false, expirationDate: 1900000000, name: "SID", value: "v2" },
  { domain: "photos.google.com", hostOnly: true, path: "/", secure: true, httpOnly: true, name: "OSID", value: "v3" },
  { domain: ".mail.google.com", hostOnly: false, path: "/", secure: true, httpOnly: true, name: "MAIL", value: "no" },
  { domain: "accounts.google.com", hostOnly: true, path: "/", secure: true, httpOnly: true, name: "LSID", value: "no" },
  { domain: ".example.com", hostOnly: false, path: "/", secure: false, httpOnly: false, name: "X", value: "no" },
];

function load({ store = {}, jar = JAR } = {}) {
  const asked = [];
  const browser = {
    storage: {
      local: {
        async get(k) { return typeof k === "string" ? (k in store ? { [k]: store[k] } : {}) : { ...store }; },
        async set(o) { Object.assign(store, o); },
        async remove(k) { delete store[k]; },
      },
      onChanged: { addListener() {} },
    },
    declarativeNetRequest: { async updateDynamicRules() {} },
    scripting: { async registerContentScripts() {}, async unregisterContentScripts() {} },
    browserAction: { setBadgeText() {}, setTitle() {}, onClicked: { addListener() {} } },
    permissions: { async contains() { return true; } },
    runtime: { onMessage: { addListener() {} }, getURL: (p) => "safari-web-extension://COOKIE-TEST/" + p, getManifest: () => ({ version: "0.45" }) },
    tabs: { async query() { return []; }, async get() { throw new Error("Tab not found"); } },
    // Safari's getAll({domain}) answers the domain and its subdomains, as the
    // WebExtension API specifies; the handler must narrow to exact hosts.
    cookies: {
      async getAll(q) {
        asked.push(plain(q));
        const d = q.domain;
        return jar.filter((c) => { const h = c.domain.replace(/^\./, ""); return h === d || h.endsWith("." + d); });
      },
    },
  };
  const fetch = () => new Promise(() => {});
  const ctx = vm.createContext({ browser, chrome: browser, console, fetch, URL, setTimeout, clearTimeout,
    setInterval, clearInterval, AbortSignal: { timeout: () => undefined }, navigator: { userAgent: "UA-TEST" } });
  vm.runInContext(SCRIPTS.map((f) => fs.readFileSync(path.join(EXT, f), "utf8")).join("\n;\n"), ctx, { filename: "background-bundle.js" });
  const handlers = vm.runInContext("handlers", ctx);
  // The hub address is read from storage asynchronously at load.
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { asked, run: async (args) => { await settle(); return plain(await handlers.cookies_export(args)); } };
}

test("the extension returns only the allowlisted hosts, HttpOnly cookies included", async () => {
  const env = load();
  const r = await env.run({});
  const names = r.cookies.map((c) => c.name).sort();
  assert.deepEqual(names, ["OSID", "SID", "__Secure-1PSID"]);
  assert.equal(r.userAgent, "UA-TEST");
  assert.ok(r.cookies.find((c) => c.name === "__Secure-1PSID").httpOnly);
});

test("a domain outside the allowlist is refused, not widened", async () => {
  const env = load();
  await assert.rejects(env.run({ domains: ["mail.google.com"] }), /not exportable/);
  await assert.rejects(env.run({ domains: ["example.com"] }), /not exportable/);
  assert.equal(env.asked.length, 0, "nothing was read");
});

test("the extension refuses when its hub is not on loopback", async () => {
  const env = load({ store: { hubUrl: "https://claude-bridge.example.herokuapp.com" } });
  await assert.rejects(env.run({}), /loopback/);
  assert.equal(env.asked.length, 0, "nothing was read");
});

test("the MCP schema requires an output path and is not a panel tool", () => {
  const t = TOOLS.find((x) => x.name === "claude_safari_cookies_export");
  assert.ok(t, "the tool is listed");
  assert.deepEqual(t.inputSchema.required, ["out"]);
  assert.ok(t.inputSchema.properties.profile);
  assert.deepEqual([...COOKIE_EXPORT_DOMAINS].sort(), ["google.com", "photos.fife.usercontent.google.com", "photos.google.com"]);
});

test("cookies become a Netscape file the google-photos-mcp reader accepts", () => {
  const txt = cookiesToNetscape(JAR.slice(0, 3));
  const rows = txt.trim().split("\n");
  assert.equal(rows[0], "# Netscape HTTP Cookie File");
  assert.equal(rows[1], "#HttpOnly_.google.com\tTRUE\t/\tTRUE\t1900000000\t__Secure-1PSID\tv1");
  assert.equal(rows[2], ".google.com\tTRUE\t/\tFALSE\t1900000000\tSID\tv2");
  // A session cookie (no expirationDate) is written with expiry 0, as curl does.
  assert.equal(rows[3], "#HttpOnly_photos.google.com\tFALSE\t/\tTRUE\t0\tOSID\tv3");
});

test("a value carrying a tab or newline is refused rather than written as a broken row", () => {
  assert.throws(() => cookiesToNetscape([{ ...JAR[1], value: "a\tb" }]), /tab or newline/);
});

test("the output path must be a new or regular file under the state root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cookie-root-"));
  const sub = path.join(root, "gp");
  fs.mkdirSync(sub, { mode: 0o700 });
  assert.equal(resolveCookieOut(path.join(sub, "cookies.txt"), root).path, path.join(fs.realpathSync(sub), "cookies.txt"));
  assert.match(resolveCookieOut("relative-cookies.txt", root).error, /absolute/);
  assert.match(resolveCookieOut(path.join(os.tmpdir(), "elsewhere-cookies.txt"), root).error, /under/);
  assert.match(resolveCookieOut(path.join(root, "missing", "cookies.txt"), root).error, /directory/);
  assert.match(resolveCookieOut(path.join(sub, "state.json"), root).error, /cookies\.txt/);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cookie-out-"));
  fs.symlinkSync(path.join(outside, "x.txt"), path.join(sub, "link-cookies.txt"));
  assert.match(resolveCookieOut(path.join(sub, "link-cookies.txt"), root).error, /symbolic link/);
  fs.symlinkSync(outside, path.join(root, "escape"));
  assert.match(resolveCookieOut(path.join(root, "escape", "cookies.txt"), root).error, /under/);
});

test("the file is written 0600 and replaced atomically", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cookie-write-"));
  const out = path.join(root, "cookies.txt");
  fs.writeFileSync(out, "old", { mode: 0o644 });
  writeCookieFile(out, "new\n");
  assert.equal(fs.readFileSync(out, "utf8"), "new\n");
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(root), ["cookies.txt"], "no temp file left behind");
});

test("duplicate domains are read once, and host-only follows the dot when Safari omits it", async () => {
  const jar = [{ domain: "photos.google.com", path: "/", secure: true, httpOnly: true, name: "OSID", value: "v" },
    { domain: ".google.com", path: "/", secure: true, httpOnly: true, name: "SID", value: "s" }];
  const env = load({ jar });
  const r = await env.run({ domains: ["google.com", "google.com", "photos.google.com"] });
  assert.equal(env.asked.length, 2);
  assert.equal(r.cookies.find((c) => c.name === "OSID").hostOnly, true);
  assert.equal(r.cookies.find((c) => c.name === "SID").hostOnly, false);
});

test("a hosted hub refuses the export: a token or an off-loopback bind", () => {
  assert.equal(cookieExportRefusal({ token: "", bind: "127.0.0.1" }), null);
  assert.match(cookieExportRefusal({ token: "t", bind: "127.0.0.1" }), /BRIDGE_TOKEN/);
  assert.match(cookieExportRefusal({ token: "", bind: "0.0.0.0" }), /loopback/);
});

test("an export with no session cookie is an error and leaves the old file alone", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cookie-finish-"));
  const out = path.join(root, "cookies.txt");
  fs.writeFileSync(out, "working\n", { mode: 0o600 });
  const empty = finishCookieExport({ cookies: [] }, out, "Photos");
  assert.match(empty.error, /no Google session cookie in profile "Photos"/);
  const nosession = finishCookieExport({ cookies: [{ ...JAR[2] }] }, out, null);
  assert.match(nosession.error, /no Google session cookie/);
  assert.equal(fs.readFileSync(out, "utf8"), "working\n");
  assert.ok(!JSON.stringify([empty, nosession]).includes("v3"), "no value in an error");
});

test("a good export writes the file and answers with no value", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cookie-finish-ok-"));
  const out = path.join(root, "cookies.txt");
  const r = finishCookieExport({ cookies: JAR.slice(0, 3), userAgent: "UA", profile: "Photos" }, out, "Photos");
  assert.deepEqual(r.result, { out, count: 3, names: ["OSID", "SID", "__Secure-1PSID"],
    domains: ["google.com", "photos.google.com"], userAgent: "UA", profile: "Photos" });
  for (const v of ["v1", "v2", "v3"]) assert.ok(!JSON.stringify(r).includes(v), "value " + v + " not in the answer");
  assert.match(fs.readFileSync(out, "utf8"), /__Secure-1PSID\tv1/);
});

// ── Through a real hub, with stand-in extension copies ───────────────────────
const { spawn } = require("node:child_process");
const { before, after } = require("node:test");
const BRIDGE = path.join(__dirname, "..", "bridge", "claude-safari-bridge.js");
const PORT = 29400 + Math.floor(Math.random() * 400);
const HUB = "http://127.0.0.1:" + PORT;
let hubProc, home, ctl, loops = [];
const seen = [];
const post = (p, body, headers = {}) => fetch(HUB + p, { method: "POST",
  headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

function copy(id, profile) {
  const headers = { "x-claude-instance": id, "x-claude-version": "0.45", "x-claude-profile": encodeURIComponent(profile) };
  return (async () => {
    for (;;) {
      let r;
      try { r = await fetch(HUB + "/pull", { method: "POST", headers, signal: ctl.signal }); }
      catch { if (ctl.signal.aborted) return; await new Promise((f) => setTimeout(f, 50)); continue; }
      if (r.status !== 200) continue;
      const call = await r.json();
      seen.push({ inst: id, ...call });
      const out = call.tool === "cookies_export"
        ? { result: { userAgent: "UA-" + profile, profile, cookies: JAR.slice(0, 3) } }
        : call.tool === "tabs" ? { result: [] } : { result: { owned: false } };
      await fetch(HUB + "/result", { method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ id: call.id, ...out }) }).catch(() => {});
    }
  })();
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cookie-hub-home-"));
  fs.mkdirSync(path.join(home, ".local", "state", "gp"), { recursive: true, mode: 0o700 });
  hubProc = spawn(process.execPath, [BRIDGE, "--serve"], { env: { ...process.env, HOME: home, BRIDGE_PORT: String(PORT),
    BRIDGE_BIND: "127.0.0.1", BRIDGE_TOKEN: "", BRIDGE_PANEL_TOOLS: "" }, stdio: ["ignore", "ignore", "inherit"] });
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { up = (await fetch(HUB + "/health")).ok; } catch { await new Promise((f) => setTimeout(f, 50)); }
  }
  assert.ok(up, "hub came up");
  ctl = new AbortController();
});

after(async () => {
  if (ctl) ctl.abort();
  if (hubProc) hubProc.kill();
  await Promise.allSettled(loops);
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

async function waitInstances(n) {
  for (let i = 0; i < 100; i++) {
    const st = await (await fetch(HUB + "/status")).json();
    if (st.instances && st.instances.length === n) return;
    await new Promise((f) => setTimeout(f, 50));
  }
  throw new Error("instances never reached " + n);
}

test("the hub's /call writes the file and never answers with a value; the path never reaches Safari", async () => {
  loops.push(copy("inst-photos", "Photos"));
  await waitInstances(1);
  const out = path.join(home, ".local", "state", "gp", "cookies.txt");
  const r = await (await post("/call", { tool: "cookies_export", args: { out } })).json();
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.result.count, 3);
  assert.equal(r.result.profile, "Photos");
  for (const v of ["v1", "v2", "v3"]) assert.ok(!JSON.stringify(r).includes(v), "value " + v + " not in /call's answer");
  const call = seen.filter((c) => c.tool === "cookies_export").pop();
  assert.equal(call.args.out, undefined, "no local path in the extension's call");
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
});

test("with two profiles connected the hub asks for one rather than guessing", async () => {
  loops.push(copy("inst-personal", "Personal"));
  await waitInstances(2);
  const out = path.join(home, ".local", "state", "gp", "cookies.txt");
  const r = await (await post("/call", { tool: "cookies_export", args: { out } })).json();
  assert.match(r.error, /pass `profile`/);
  const ok = await (await post("/call", { tool: "cookies_export", args: { out, profile: "Personal" } })).json();
  assert.equal(ok.result.profile, "Personal");
  assert.equal(seen.filter((c) => c.tool === "cookies_export").pop().inst, "inst-personal");
});

for (const [label, argv, env] of [["--panel", ["--panel"], {}], ["CLAUDE_SAFARI_PANEL=1", [], { CLAUDE_SAFARI_PANEL: "1" }]]) {
  test("a chat panel's MCP child refuses the export (" + label + ")", async () => {
    const child = spawn(process.execPath, [BRIDGE, ...argv], { env: { ...process.env, HOME: home, BRIDGE_PORT: String(PORT), ...env },
      stdio: ["pipe", "pipe", "inherit"] });
    let buf = "";
    child.stdout.setEncoding("utf8");
    const reply = new Promise((resolve) => child.stdout.on("data", (c) => { buf += c; if (buf.includes("\n")) resolve(JSON.parse(buf.split("\n")[0])); }));
    const before = seen.length;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_safari_cookies_export",
      arguments: { out: path.join(home, ".local", "state", "gp", "panel-cookies.txt"), profile: "Photos" } } }) + "\n");
    const msg = await reply;
    child.kill();
    assert.equal(msg.result.isError, true);
    assert.match(msg.result.content[0].text, /panel/);
    assert.equal(seen.length, before, "Safari was never asked");
  });
}
