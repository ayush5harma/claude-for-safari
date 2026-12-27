// hosting/deploy-heroku.sh run start to finish with every outside command
// faked: nothing reaches Heroku. The hub's token must not reach the output,
// which ends up in scrollback, CI logs and agent transcripts.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "..", "hosting", "deploy-heroku.sh");
const SECRET = "not-a-real-secret-0123456789abcdef";

function deploy(t, existingToken) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-safari-deploy-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  const fake = (name, body) => fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  fake("heroku", `case "$1 $2" in
  "config:get BRIDGE_TOKEN") printf '%s' "$FAKE_TOKEN" ;;
  "apps:info -a") case "$*" in *--json*) echo '{"app":{"web_url":"https://bridge.example.com/"}}' ;; esac ;;
  "config -a") echo '{}' ;;
esac`);
  fake("openssl", `printf '%s\\n' "${SECRET}"`);
  fake("git", "exit 0");
  // The script pipes a new secret to curl on stdin: read it, or the writer sees a broken pipe.
  fake("curl", "cat >/dev/null 2>&1 </dev/stdin || true; exit 0");
  fake("sleep", "exit 0");
  fake("jq", "exit 1");
  const r = spawnSync("bash", [SCRIPT, "test-app"], {
    env: { HOME: home, PATH: bin + ":/usr/bin:/bin", FAKE_TOKEN: existingToken },
    encoding: "utf8", timeout: 60000,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout + r.stderr;
}

for (const [name, existing] of [["kept from an earlier deploy", SECRET], ["minted by this run", ""]]) {
  test(`deploy-heroku.sh does not print a token ${name}`, (t) => {
    const out = deploy(t, existing);
    assert.match(out, /hub is UP: https:\/\/bridge\.example\.com/);
    assert.ok(!out.includes(SECRET), "the token is in the script's output");
    // It still says how to get the value the devices need.
    assert.match(out, /heroku config:get BRIDGE_TOKEN -a test-app/);
  });
}
