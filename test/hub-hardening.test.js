// What a hub exposed to the internet must do (bridge/claude-safari-bridge.js):
// the app-only mode, the token floor and the record of failed authentications.
// The hub is spawned with a stub claude, so nothing here reaches a model.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const BRIDGE = path.join(__dirname, "..", "bridge", "claude-safari-bridge.js");
const BRIDGE_TOKEN = "bridge-token-for-hardening-tests-0001";
const APP_TOKEN = "app-token-for-hardening-tests-0000001";

let stubDir = null;
let stub = null;
before(() => {
  stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-safari-hardening-stub-"));
  stub = path.join(stubDir, "claude");
  // The startup probe only: no test here submits a job that runs.
  fs.writeFileSync(stub, "#!/bin/sh\necho '--restricted --tools --json-schema --no-session-persistence'\n", { mode: 0o755 });
});
after(() => fs.rmSync(stubDir, { recursive: true, force: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// A variable set to undefined is removed, whatever the host's shell has.
async function startHub(t, env, { expectExit = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-safari-hardening-home-"));
  const port = await freePort();
  const childEnv = { PATH: process.env.PATH, HOME: home, BRIDGE_PORT: String(port), BRIDGE_BIND: "127.0.0.1",
    CLAUDE_BIN: stub, ...env };
  for (const k of Object.keys(childEnv)) if (childEnv[k] === undefined) delete childEnv[k];
  const proc = spawn(process.execPath, [BRIDGE, "--serve"], { env: childEnv, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (c) => { stderr += c; });
  const exited = new Promise((r) => proc.on("exit", (code, signal) => r({ code, signal })));
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) { proc.kill(); await exited; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const hub = { base, home, port, exited, stderr: () => stderr };
  if (expectExit) return hub;
  for (let i = 0; i < 200; i++) {
    try { await fetch(base + "/health"); return hub; } catch {}
    await sleep(30);
  }
  throw new Error("hub did not start: " + stderr);
}

const bearer = (token) => ({ authorization: "Bearer " + token });
const status = async (hub, p, { method = "GET", headers = {}, body } = {}) =>
  (await fetch(hub.base + p, { method, headers, body, signal: AbortSignal.timeout(5000) })).status;
const refused = async (hub) => {
  const out = await Promise.race([hub.exited, sleep(5000).then(() => null)]);
  assert.ok(out, "the hub kept running");
  assert.equal(out.code, 1);
  return hub.stderr();
};

// ── App-only mode ────────────────────────────────────────────────────────────
const BROWSER_ROUTES = [["POST", "/chat"], ["POST", "/pull"], ["GET", "/pull"], ["POST", "/result"], ["POST", "/call"],
  ["POST", "/relay"], ["GET", "/status"], ["GET", "/"], ["GET", "/nothing"], ["POST", "/health"]];

test("BRIDGE_APP_ONLY=1 answers 404 to everything but /app/* and the health check, whatever token is sent", async (t) => {
  const secret = "0123456789abcdef".repeat(2);
  const hub = await startHub(t, { BRIDGE_APP_ONLY: "1", BRIDGE_APP_TOKEN: APP_TOKEN, BRIDGE_TOKEN,
    BRIDGE_CODEX_PANEL: "1", CODEX_API_KEY: "codex-key", EIDER_MANIFEST_SECRET: secret });
  for (const headers of [{}, bearer(BRIDGE_TOKEN), bearer(APP_TOKEN)]) {
    for (const [method, p] of [...BROWSER_ROUTES, ["GET", "/eider/manifest/" + secret + ".plist"]]) {
      const body = method === "POST" ? JSON.stringify({ prompt: "hello", tool: "tabs" }) : undefined;
      assert.equal(await status(hub, p, { method, headers, body }), 404, method + " " + p);
    }
  }
  assert.equal(await status(hub, "/app/health", { headers: bearer(APP_TOKEN) }), 200);
  assert.equal(await status(hub, "/app/health"), 401);
  assert.equal(await status(hub, "/app/health", { headers: bearer(BRIDGE_TOKEN) }), 401);
  assert.equal(await status(hub, "/app/jobs", { method: "POST", headers: bearer(APP_TOKEN), body: "{}" }), 400);
  // A platform's check carries no token, so the answer says nothing but that it is up.
  const health = await fetch(hub.base + "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  // No panel, so nothing is written for one.
  assert.equal(fs.existsSync(path.join(hub.home, ".cache", "claude-safari", "chat-mcp.json")), false);
});

test("an app-only hub binds off loopback with the app token alone", async (t) => {
  const hub = await startHub(t, { BRIDGE_APP_ONLY: "1", BRIDGE_BIND: "0.0.0.0", BRIDGE_APP_TOKEN: APP_TOKEN, BRIDGE_TOKEN: undefined });
  assert.equal(await status(hub, "/app/health", { headers: bearer(APP_TOKEN) }), 200);
  assert.equal(await status(hub, "/call", { method: "POST", body: "{}" }), 404);
});

// Sends a Host the hub is not bound to, as a request through a platform's
// router or a domain name does. fetch() does not let a caller set Host.
const statusVia = (hub, host, p, headers = {}) => new Promise((resolve, reject) => {
  const req = require("node:http").request({ host: "127.0.0.1", port: hub.port, path: p, method: "GET",
    headers: { host, ...headers }, timeout: 5000 }, (res) => { res.resume(); resolve(res.statusCode); });
  req.on("error", reject);
  req.end();
});

test("an app-only hub answers under a domain name, and a hub with no token still refuses one", async (t) => {
  // Found 2026-12-29: with BRIDGE_APP_TOKEN alone every request under a name
  // other than loopback got 403, so a hosted app-only hub could not be reached.
  const hub = await startHub(t, { BRIDGE_APP_ONLY: "1", BRIDGE_BIND: "0.0.0.0", BRIDGE_APP_TOKEN: APP_TOKEN, BRIDGE_TOKEN: undefined });
  assert.equal(await statusVia(hub, "hub.example.com", "/health"), 200);
  assert.equal(await statusVia(hub, "hub.example.com", "/app/health", bearer(APP_TOKEN)), 200);
  assert.equal(await statusVia(hub, "hub.example.com", "/app/health"), 401);
  assert.equal(await statusVia(hub, "hub.example.com", "/status"), 404);

  // The rebinding guard stays where nothing else guards: no token at all.
  const open = await startHub(t, { BRIDGE_APP_TOKEN: undefined, BRIDGE_TOKEN: undefined });
  assert.equal(await statusVia(open, "hub.example.com", "/health"), 403);
  // And with the app token on a loopback hub that has no bridge token, the
  // browser routes are still unauthenticated, so the guard stays for them.
  const mixed = await startHub(t, { BRIDGE_APP_TOKEN: APP_TOKEN, BRIDGE_TOKEN: undefined });
  assert.equal(await statusVia(mixed, "hub.example.com", "/health"), 403);
});

test("an app-only hub refuses to start without an app token, or on a value it does not understand", async (t) => {
  const none = await startHub(t, { BRIDGE_APP_ONLY: "1", BRIDGE_TOKEN }, { expectExit: true });
  assert.match(await refused(none), /refusing to start: BRIDGE_APP_ONLY needs BRIDGE_APP_TOKEN/);
  // "true" read as off would publish the browser bridge the owner asked to close.
  const odd = await startHub(t, { BRIDGE_APP_ONLY: "true", BRIDGE_APP_TOKEN: APP_TOKEN, BRIDGE_TOKEN }, { expectExit: true });
  assert.match(await refused(odd), /refusing to start: BRIDGE_APP_ONLY must be 1, 0 or unset/);
});

test("without BRIDGE_APP_ONLY the browser routes answer as before", async (t) => {
  for (const value of [undefined, "0"]) {
    const hub = await startHub(t, { BRIDGE_APP_ONLY: value, BRIDGE_APP_TOKEN: APP_TOKEN, BRIDGE_TOKEN });
    assert.equal(await status(hub, "/status", { headers: bearer(BRIDGE_TOKEN) }), 200);
    assert.equal(await status(hub, "/health", { headers: bearer(BRIDGE_TOKEN) }), 200);
    assert.equal(await status(hub, "/health"), 401);
    assert.equal(fs.existsSync(path.join(hub.home, ".cache", "claude-safari", "chat-mcp.json")), true);
  }
});

// ── Token floor ──────────────────────────────────────────────────────────────
test("a token under 32 characters stops the hub, and the refusal does not quote it", async (t) => {
  const short = "Zq7".repeat(10) + "Z";   // 31
  for (const env of [{ BRIDGE_TOKEN: short }, { BRIDGE_APP_TOKEN: short }, { BRIDGE_TOKEN, BRIDGE_APP_TOKEN: short }]) {
    const hub = await startHub(t, env, { expectExit: true });
    const err = await refused(hub);
    assert.match(err, /refusing to start: BRIDGE(_APP)?_TOKEN is shorter than 32 characters/);
    assert.ok(!err.includes("Zq7"), "no part of the token");
  }
  const hub = await startHub(t, { BRIDGE_TOKEN: "k".repeat(32), BRIDGE_APP_TOKEN: "m".repeat(32) });
  assert.equal(await status(hub, "/app/health", { headers: bearer("m".repeat(32)) }), 200);
});

// ── Failed authentications ───────────────────────────────────────────────────
const failures = (hub) => hub.stderr().split("\n").filter((l) => l.includes("authentication failed"));

test("a failed authentication is counted and logged without any part of the token", async (t) => {
  const hub = await startHub(t, { BRIDGE_TOKEN, BRIDGE_APP_TOKEN: APP_TOKEN });
  await sleep(100);
  const before = failures(hub).length;   // the start-up wait's own tokenless probes
  const wrong = "WRONGSECRET-" + "q".repeat(32);
  assert.equal(await status(hub, "/app/health", { headers: bearer(wrong) }), 401);
  assert.equal(await status(hub, "/app/jobs", { method: "POST", body: "{}" }), 401);
  assert.equal(await status(hub, "/status", { headers: bearer(APP_TOKEN) }), 401);
  // A token in the path by mistake must not reach the log either.
  assert.equal(await status(hub, "/" + wrong + "?t=" + wrong), 401);
  assert.equal(await status(hub, "/app/health", { headers: bearer(APP_TOKEN) }), 200);
  await sleep(100);
  const lines = failures(hub).slice(before);
  assert.equal(lines.length, 4, hub.stderr());
  assert.match(lines[0], new RegExp("authentication failed on /app \\(wrong credentials\\), " + (before + 1) + " since start"));
  assert.match(lines[1], /authentication failed on \/app \(no credentials\)/);
  assert.match(lines[2], /authentication failed on the bridge \(wrong credentials\)/);
  assert.match(lines[3], new RegExp(", " + (before + 4) + " since start"));
  for (const secret of ["WRONGSECRET", "qqqqqqqq", APP_TOKEN.slice(0, 9), APP_TOKEN.slice(-9), BRIDGE_TOKEN.slice(0, 12)]) {
    assert.ok(!hub.stderr().includes(secret), secret + " in the log");
  }
});

test("a flood of failed authentications does not flood the log, and the count stays right", async (t) => {
  const hub = await startHub(t, { BRIDGE_TOKEN, BRIDGE_APP_TOKEN: APP_TOKEN });
  for (let i = 0; i < 205; i++) await status(hub, "/app/health", { headers: bearer("x".repeat(40)) });
  await sleep(100);
  const lines = failures(hub);
  assert.ok(lines.length >= 10 && lines.length <= 16, lines.length + " lines");
  assert.match(lines[lines.length - 1], /, 200 since start/);
});
