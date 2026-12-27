// What the hosting scripts install and how they handle tokens. The scripts run
// against stand-ins for heroku, curl and git, so nothing here leaves this
// machine.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HOSTING = path.join(__dirname, "..", "hosting");
const read = (...p) => fs.readFileSync(path.join(HOSTING, ...p), "utf8");
const json = (...p) => JSON.parse(read(...p));
const EXACT = /^\d+\.\d+\.\d+$/;

// ── Pinned versions ──────────────────────────────────────────────────────────
for (const dir of ["heroku", "vps"]) {
  test("hosting/" + dir + " pins exact versions and its lockfile agrees", () => {
    const pkg = json(dir, "package.json");
    const lock = json(dir, "package-lock.json");
    assert.ok(Object.keys(pkg.dependencies).length);
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      assert.match(version, EXACT, name + " " + version);
      assert.equal(lock.packages["node_modules/" + name].version, version, name);
    }
    assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies, "npm ci refuses a lock that disagrees");
    assert.equal(lock.packages[""].engines.node, pkg.engines.node);
    for (const [where, entry] of Object.entries(lock.packages)) {
      if (where) assert.match(entry.integrity || "", /^sha512-/, where + " has no checksum");
    }
  });
}

test("the VM installs the same claude as the dyno, with npm ci, on the same Node line", () => {
  const heroku = json("heroku", "package.json"), vps = json("vps", "package.json");
  assert.deepEqual(Object.keys(vps.dependencies), ["@anthropic-ai/claude-code"]);
  assert.equal(vps.dependencies["@anthropic-ai/claude-code"], heroku.dependencies["@anthropic-ai/claude-code"]);
  assert.equal(vps.engines.node, heroku.engines.node);
  const script = read("setup-bridge-server.sh");
  assert.match(script, /npm ci/);
  assert.ok(!/npm (install|i) /.test(script), "nothing installed at whatever is newest");
  assert.match(script, new RegExp("setup_" + heroku.engines.node.replace(".x", "") + "\\.x"));
});

// ── Stand-ins ────────────────────────────────────────────────────────────────
const { spawnSync } = require("node:child_process");
const os = require("node:os");

// One script plays every outside command. It records each call (argv, what a
// header file held) and keeps the app's config vars in state.json.
const FAKE = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const root = path.dirname(__dirname);
const name = path.basename(process.argv[1]), argv = process.argv.slice(2);
const stateFile = path.join(root, "state.json");
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
const call = { name, argv };
const record = () => fs.appendFileSync(path.join(root, "calls.jsonl"), JSON.stringify(call) + "\\n");
if (name === "heroku") {
  record();
  const cmd = argv[0];
  if (cmd === "apps:info" && argv.includes("--json")) console.log(JSON.stringify({ app: { web_url: "https://fake-hub.example/" } }));
  if (cmd === "auth:token") console.log("heroku-api-key-SECRET");
  if (cmd === "config:get") {
    if (state.failConfigGet) process.exit(1);
    console.log(state.config[argv[1]] || "");
  }
  if (cmd === "config" && argv.includes("--json")) console.log(JSON.stringify(state.config));
  if (cmd === "config:set") {
    for (const a of argv.slice(1)) if (/^[A-Z_]+=/.test(a)) state.config[a.slice(0, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
    save();
  }
} else if (name === "curl") {
  call.headers = argv.filter((a, i) => argv[i - 1] === "-H" && a.startsWith("@")).map((a) => fs.readFileSync(a.slice(1), "utf8").trim());
  if (argv.includes("PATCH")) {
    call.body = JSON.parse(fs.readFileSync(0, "utf8"));
    Object.assign(state.config, call.body);
    save();
  }
  record();
  if (argv.some((a) => a.endsWith("/health"))) console.log(JSON.stringify({ ok: true, panelTools: "read" }));
} else if (name === "git") {
  if (argv.includes("push")) call.staged = fs.readdirSync(argv[argv.indexOf("-C") + 1]).sort();
  record();
} else {
  record();
}
`;

function fakes(t, names, config = {}, state = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-safari-hosting-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "bin"));
  fs.mkdirSync(path.join(root, "home"));
  for (const n of names) fs.writeFileSync(path.join(root, "bin", n), FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(root, "state.json"), JSON.stringify({ config, ...state }));
  const env = (extra) => ({ HOME: path.join(root, "home"), TMPDIR: root,
    PATH: path.join(root, "bin") + ":" + path.dirname(process.execPath) + ":/usr/bin:/bin", ...extra });
  const calls = () => {
    const f = path.join(root, "calls.jsonl");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  };
  return { root, env, calls, config: () => JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")).config };
}

const run = (script, args, env) => {
  const r = spawnSync("bash", [script, ...args], { env, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: r.stdout + r.stderr };
};
const commandLines = (calls) => calls.map((c) => c.name + " " + c.argv.join(" ")).join("\n");

// ── Deploying to Heroku ──────────────────────────────────────────────────────
function heroku(t, config, state) {
  const f = fakes(t, ["heroku", "curl", "git", "sleep"], config, state);
  const deploy = (args = [], extra = {}) => run(path.join(HOSTING, "deploy-heroku.sh"), args, f.env(extra));
  return { ...f, deploy };
}
const LIVE_TOKEN = "ab12".repeat(12), LIVE_APP_TOKEN = "cd34".repeat(12);
const LIVE = { BRIDGE_BIND: "0.0.0.0", BRIDGE_TOKEN: LIVE_TOKEN, BRIDGE_APP_TOKEN: LIVE_APP_TOKEN, BRIDGE_CODEX_PANEL: "1",
  BRIDGE_CODEX_REQUIRE_API_KEY: "1", CLAUDE_BIN: "/app/node_modules/.bin/claude", CODEX_BIN: "/app/node_modules/.bin/codex",
  CLAUDE_CODE_OAUTH_TOKEN: "live-oauth-SECRET", BRIDGE_APP_TIME_ZONE: "Europe/Lisbon" };
const changes = (calls) => calls.filter((c) => c.argv[0] === "config:set" || c.argv.includes("PATCH") || c.argv.includes("push"));

test("--app-only sets up a hub for the app alone, minting its token and setting the allowlists it is told", (t) => {
  const h = heroku(t);
  const r = h.deploy(["--app-only", "my-hub"], { BRIDGE_APP_FETCH_DOMAINS: "www.bank.example, bank.example",
    BRIDGE_APP_JOB_DOMAINS: "himalayas.app", CLAUDE_CODE_OAUTH_TOKEN: "oauth-SECRET" });
  assert.equal(r.code, 0, r.out);
  const config = h.config();
  assert.match(config.BRIDGE_APP_TOKEN, /^[0-9a-f]{48}$/);
  assert.deepEqual({ ...config, BRIDGE_APP_TOKEN: "-" }, { BRIDGE_APP_TOKEN: "-", BRIDGE_APP_ONLY: "1", BRIDGE_BIND: "0.0.0.0",
    CLAUDE_BIN: "/app/node_modules/.bin/claude", CLAUDE_CODE_OAUTH_TOKEN: "oauth-SECRET", BRIDGE_APP_TIME_ZONE: "UTC",
    BRIDGE_APP_FETCH_DOMAINS: "www.bank.example, bank.example", BRIDGE_APP_JOB_DOMAINS: "himalayas.app" });
  const lines = commandLines(h.calls());
  for (const secret of [config.BRIDGE_APP_TOKEN, "oauth-SECRET", "heroku-api-key-SECRET"]) {
    assert.ok(!lines.includes(secret), "no secret on a command line");
    assert.ok(!r.out.includes(secret), "nor on the terminal");
  }
  const checked = h.calls().find((c) => c.name === "curl" && c.argv.some((a) => a.endsWith("/app/health")));
  assert.deepEqual(checked.headers, ["Authorization: Bearer " + config.BRIDGE_APP_TOKEN], "the token was tried");
  const push = h.calls().find((c) => c.staged);
  assert.ok(push.staged.includes("package-lock.json"), "npm ci needs the lockfile: " + push.staged);
  assert.match(r.out, /BRIDGE_APP_SHOP_DOMAINS/, "says which lists are still empty");

  // A later run, flag or not, keeps the hub app-only and its token.
  const again = h.deploy([]);
  assert.equal(again.code, 0, again.out);
  assert.equal(h.config().BRIDGE_APP_TOKEN, config.BRIDGE_APP_TOKEN);
  assert.ok(!("BRIDGE_TOKEN" in h.config()) && !("BRIDGE_CODEX_PANEL" in h.config()), again.out);
});

test("the deploy sets the TeX settings it is handed, and none by itself", (t) => {
  const h = heroku(t);
  assert.equal(h.deploy(["--app-only", "my-hub"]).code, 0);
  assert.ok(!Object.keys(h.config()).some((k) => /TEX|COMPILES/.test(k)), "off unless asked for");
  const vars = { BRIDGE_APP_TEX: "1", BRIDGE_APP_TEX_PREAMBLES: "a".repeat(64), BRIDGE_APP_TEX_COMMANDS: "begin,end,item" };
  const r = h.deploy(["my-hub"], vars);
  assert.equal(r.code, 0, r.out);
  for (const [name, value] of Object.entries(vars)) assert.equal(h.config()[name], value, name);
});

test("making a full hub app-only names the secrets it no longer uses, and leaves them in place", (t) => {
  const unused = { BRIDGE_TOKEN: LIVE_TOKEN, CODEX_API_KEY: "codex-SECRET", EIDER_MANIFEST_SECRET: "ef".repeat(20) };
  const h = heroku(t, { ...LIVE, ...unused });
  const r = h.deploy(["--app-only", "live-hub"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Set but unused on an app-only hub: BRIDGE_TOKEN CODEX_API_KEY EIDER_MANIFEST_SECRET/);
  assert.match(r.out, /heroku config:unset BRIDGE_TOKEN CODEX_API_KEY EIDER_MANIFEST_SECRET -a live-hub/);
  for (const [name, value] of Object.entries(unused)) {
    assert.equal(h.config()[name], value, name + " is left for the owner to unset");
    assert.ok(!r.out.includes(value), name + " is not shown");
  }
  assert.ok(!h.calls().some((c) => c.argv[0] === "config:unset"));

  const clean = heroku(t);
  assert.ok(!/Set but unused/.test(clean.deploy(["--app-only", "new-hub"]).out));
});

test("a re-deploy of a full hub writes what it always wrote and shows no token", (t) => {
  const h = heroku(t, { ...LIVE });
  const r = h.deploy(["live-hub"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(h.config(), LIVE, "nothing added, nothing changed");
  const set = h.calls().filter((c) => c.argv[0] === "config:set");
  assert.deepEqual(set.map((c) => c.argv.slice(3).map((a) => a.split("=")[0]).sort()),
    [["BRIDGE_BIND", "BRIDGE_CODEX_PANEL", "BRIDGE_CODEX_REQUIRE_API_KEY", "CLAUDE_BIN", "CODEX_BIN"]]);
  assert.ok(!h.calls().some((c) => c.argv.includes("PATCH")), "no secret to write");
  for (const secret of [LIVE_TOKEN, LIVE_APP_TOKEN, "live-oauth-SECRET"]) {
    assert.ok(!commandLines(h.calls()).includes(secret) && !r.out.includes(secret));
  }
  assert.match(r.out, /heroku config:get BRIDGE_TOKEN -a live-hub/);
  const shown = h.deploy(["--print-token", "live-hub"]);
  assert.ok(shown.out.includes(LIVE_TOKEN), "printed when asked for");
});

test("a first full deploy mints BRIDGE_TOKEN without showing it", (t) => {
  const h = heroku(t);
  const r = h.deploy(["new-hub"]);
  assert.equal(r.code, 0, r.out);
  const token = h.config().BRIDGE_TOKEN;
  assert.match(token, /^[0-9a-f]{48}$/);
  assert.ok(!commandLines(h.calls()).includes(token) && !r.out.includes(token));
  assert.ok(!("BRIDGE_APP_ONLY" in h.config()));
});

test("an app hub with no time zone set is not re-deployed until one is chosen", (t) => {
  const { BRIDGE_APP_TIME_ZONE, ...zoneless } = LIVE;
  const h = heroku(t, zoneless);
  const r = h.deploy(["live-hub"]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /BRIDGE_APP_TIME_ZONE is not set on live-hub/);
  assert.deepEqual(changes(h.calls()), [], "stopped before changing anything");
  const chosen = h.deploy(["live-hub"], { BRIDGE_APP_TIME_ZONE: "Asia/Kolkata" });
  assert.equal(chosen.code, 0, chosen.out);
  assert.equal(h.config().BRIDGE_APP_TIME_ZONE, "Asia/Kolkata");
});

test("a token the hub would now refuse stops the deploy before anything changes", (t) => {
  for (const name of ["BRIDGE_TOKEN", "BRIDGE_APP_TOKEN"]) {
    const h = heroku(t, { ...LIVE, [name]: "short-SECRET" });
    const r = h.deploy(["live-hub"]);
    assert.notEqual(r.code, 0);
    assert.match(r.out, new RegExp(name + " on live-hub is shorter than 32 characters"));
    assert.ok(!r.out.includes("short-SECRET"));
    assert.deepEqual(changes(h.calls()), []);
  }
});

test("a config var that cannot be read is not taken to be missing and minted over", (t) => {
  const h = heroku(t, { ...LIVE }, { failConfigGet: true });
  const r = h.deploy(["live-hub"]);
  assert.notEqual(r.code, 0);
  assert.deepEqual(h.config(), LIVE);
  assert.deepEqual(changes(h.calls()), []);
});

test("an unknown option is refused", (t) => {
  const h = heroku(t);
  const r = h.deploy(["--apponly"]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /unknown option --apponly/);
  assert.deepEqual(h.calls(), []);
});

// ── The VM and the Mac ───────────────────────────────────────────────────────
test("the VM script refuses a short token before it installs anything", (t) => {
  const f = fakes(t, ["apt-get", "npm", "curl", "systemctl"]);
  fs.writeFileSync(path.join(f.root, "bin", "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
  const r = run(path.join(HOSTING, "setup-bridge-server.sh"), [],
    f.env({ BRIDGE_TOKEN: "short-SECRET", CLAUDE_CODE_OAUTH_TOKEN: "o", BRIDGE_DOMAIN: "b.example" }));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /BRIDGE_TOKEN is shorter than 32 characters/);
  assert.ok(!r.out.includes("short-SECRET"));
  assert.deepEqual(f.calls(), []);
  assert.ok(!/Authorization: Bearer \$BRIDGE_TOKEN"/.test(read("setup-bridge-server.sh")), "the token is on no command line");
});

test("install.sh refuses a short token before it replaces the agent", (t) => {
  const f = fakes(t, ["curl", "launchctl", "plutil"]);
  const r = run(path.join(HOSTING, "..", "install.sh"), ["--bridge-only"], f.env({ BRIDGE_TOKEN: "short-SECRET" }));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /BRIDGE_TOKEN is shorter than 32 characters/);
  assert.ok(!r.out.includes("short-SECRET"));
  assert.deepEqual(f.calls(), []);
});

test("install.sh probes the hub without putting the token on a command line", (t) => {
  const f = fakes(t, ["curl", "launchctl", "plutil"]);
  const r = run(path.join(HOSTING, "..", "install.sh"), ["--bridge-only"], f.env({ BRIDGE_TOKEN: LIVE_TOKEN }));
  assert.equal(r.code, 0, r.out);
  const probes = f.calls().filter((c) => c.name === "curl");
  assert.ok(probes.length, r.out);
  for (const p of probes) assert.deepEqual(p.headers, ["Authorization: Bearer " + LIVE_TOKEN]);
  assert.ok(!commandLines(f.calls()).includes(LIVE_TOKEN) && !r.out.includes(LIVE_TOKEN));
});
