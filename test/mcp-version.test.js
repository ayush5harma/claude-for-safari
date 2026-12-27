// The version the MCP server reports in `initialize` is the extension
// manifest's, the one version this repository states.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BRIDGE = path.join(__dirname, "..", "bridge", "claude-safari-bridge.js");
const MANIFEST = path.join(__dirname, "..", "extension", "manifest.json");

// `initialize` makes sure a hub is up first, and spawns a DETACHED one when its
// 400 ms probe gets no answer. A stand-in hub was not enough: measured
// 2026-12-27, a probe that ran late left a real hub running after the test. So
// the child is given a spawn that does nothing, and a port nothing serves.
const NO_SPAWN = `require("node:child_process").spawn = () => ({ unref() {} });`;

async function reportedVersion(t, bridge) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-safari-version-test-"));
  const preload = path.join(home, "no-spawn.js");
  fs.writeFileSync(preload, NO_SPAWN);
  const mcp = spawn(process.execPath, ["--require", preload, bridge], {
    env: { ...process.env, HOME: home, BRIDGE_PORT: "1", BRIDGE_TOKEN: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => { mcp.kill(); fs.rmSync(home, { recursive: true, force: true }); });
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  let out = "";
  for await (const chunk of mcp.stdout) {
    out += chunk;
    if (out.includes("\n")) break;
  }
  return JSON.parse(out.split("\n")[0]).result.serverInfo.version;
}

test("the MCP server reports the extension manifest's version", async (t) => {
  const { version } = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  assert.equal(await reportedVersion(t, BRIDGE), version);
});

// The hosted deploys copy the bridge file and nothing else.
test("a copy of the bridge with no manifest beside it says the version is unknown", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-safari-lone-bridge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copy = path.join(dir, "app", "claude-safari-bridge.js");
  fs.mkdirSync(path.dirname(copy));
  fs.copyFileSync(BRIDGE, copy);
  assert.equal(await reportedVersion(t, copy), "unknown");
});
