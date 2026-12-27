// DNS rebinding: a web page whose own name is re-pointed at 127.0.0.1 reaches
// a loopback hub, and the only thing that still tells it apart is the Host
// header. The real hub, on a spare port with HOME in a scratch directory.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const BRIDGE = path.join(__dirname, "..", "bridge", "claude-safari-bridge.js");

// A port the OS just handed out, so never the real hub's 29170.
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

async function startHub(t, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-safari-host-test-"));
  const port = await freePort();
  const hub = spawn(process.execPath, [BRIDGE, "--serve"], {
    env: { ...process.env, HOME: home, BRIDGE_PORT: String(port), BRIDGE_BIND: "127.0.0.1", BRIDGE_TOKEN: "", ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(() => { hub.kill(); fs.rmSync(home, { recursive: true, force: true }); });
  const auth = env.BRIDGE_TOKEN ? { authorization: "Bearer " + env.BRIDGE_TOKEN } : {};
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`, { headers: auth })).ok) return port; } catch {}
    await new Promise((f) => setTimeout(f, 50));
  }
  assert.fail("hub did not come up on port " + port);
}

// fetch() will not let a caller choose Host, so this is node:http.
const send = (port, method, url, headers) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, method, path: url, headers }, (res) => {
    let body = "";
    res.on("data", (c) => { body += c; });
    res.on("end", () => resolve({ status: res.statusCode, body }));
  });
  req.on("error", reject);
  req.setTimeout(3000, () => req.destroy(new Error(method + " " + url + " was not answered")));
  req.end();
});

// The status line and body of a request written byte for byte.
const raw = (port, lines) => new Promise((resolve, reject) => {
  const sock = net.connect(port, "127.0.0.1", () => sock.write(lines.join("\r\n") + "\r\n\r\n"));
  let data = "";
  const done = () => {
    sock.destroy();
    const [head, ...rest] = data.split("\r\n\r\n");
    resolve({ status: Number(head.split(" ")[1]), head, body: rest.join("\r\n\r\n") });
  };
  sock.on("data", (c) => { data += c; });
  sock.setTimeout(500, done);
  sock.on("end", done);
  sock.on("error", reject);
});

const ENDPOINTS = [["GET", "/health"], ["GET", "/status"], ["GET", "/pull"], ["GET", "/nothing"],
  ["POST", "/pull"], ["POST", "/result"], ["POST", "/relay"], ["POST", "/chat"], ["POST", "/call"],
  ["OPTIONS", "/call"]];
const FOREIGN = ["evil.example", "evil.example:29170", "127.0.0.1.evil.example", "localhost.evil.example:80",
  "evil.example@127.0.0.1", "192.168.1.10", "[::2]"];

test("a tokenless hub refuses every request whose Host is not a loopback name", async (t) => {
  const port = await startHub(t);
  for (const host of FOREIGN) {
    for (const [method, url] of ENDPOINTS) {
      const r = await send(port, method, url, { host });
      assert.deepEqual([r.status, r.body], [403, ""], `${method} ${url} with Host ${JSON.stringify(host)}`);
    }
  }
  // Byte for byte: node's client replaces an empty Host with the real one.
  for (const lines of [["GET /status HTTP/1.0"], ["GET /status HTTP/1.1", "Host:", "Connection: close"]]) {
    assert.equal((await raw(port, lines)).status, 403, JSON.stringify(lines));
  }
});

test("a WebSocket upgrade with a foreign Host is refused", async (t) => {
  const port = await startHub(t);
  const r = await raw(port, ["GET /status HTTP/1.1", "Host: evil.example", "Connection: Upgrade",
    "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="]);
  assert.equal(r.status, 403);
});

test("loopback Host names are served as before, with or without a port", async (t) => {
  const port = await startHub(t);
  for (const host of ["127.0.0.1", `127.0.0.1:${port}`, "localhost", `LocalHost:${port}`, "[::1]", `[::1]:${port}`]) {
    for (const url of ["/health", "/status"]) {
      const r = await send(port, "GET", url, { host });
      assert.equal(r.status, 200, `GET ${url} with Host ${host}`);
      assert.equal(JSON.parse(r.body).ok, true);
    }
  }
  // The Origin checks still apply behind the Host check.
  for (const url of ["/pull", "/call", "/chat"]) {
    const r = await send(port, "POST", url, { host: `127.0.0.1:${port}`, origin: "https://evil.example" });
    assert.equal(r.status, 403, `POST ${url} with a web Origin`);
  }
});

// A hosted hub is reached by its own domain: Heroku's router, or Caddy in
// front of a loopback bind (hosting/setup-bridge-server.sh). Both set a token,
// which a rebound page does not have.
test("a hub with a token answers its own domain, and only with the token", async (t) => {
  // At least 32 characters: a hub refuses to start with a shorter token.
  const token = "test-token-for-the-host-check-0123456789";
  const port = await startHub(t, { BRIDGE_TOKEN: token });
  const host = "bridge.example.com";
  const ok = await send(port, "GET", "/health", { host, authorization: "Bearer " + token });
  assert.equal(ok.status, 200);
  for (const [method, url] of ENDPOINTS) {
    const r = await send(port, method, url, { host });
    assert.equal(r.status, 401, `${method} ${url} without the token`);
  }
});
