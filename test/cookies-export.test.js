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
  assert.match(resolveCookieOut("relative.txt", root).error, /absolute/);
  assert.match(resolveCookieOut(path.join(os.tmpdir(), "elsewhere.txt"), root).error, /under/);
  assert.match(resolveCookieOut(path.join(root, "missing", "c.txt"), root).error, /directory/);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cookie-out-"));
  fs.symlinkSync(path.join(outside, "x.txt"), path.join(sub, "link.txt"));
  assert.match(resolveCookieOut(path.join(sub, "link.txt"), root).error, /symbolic link/);
  fs.symlinkSync(outside, path.join(root, "escape"));
  assert.match(resolveCookieOut(path.join(root, "escape", "c.txt"), root).error, /under/);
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
