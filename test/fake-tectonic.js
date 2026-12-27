// A stand-in for tectonic, so the suite needs no TeX. It records its argv,
// environment, working folder and the files in it, then writes resume.pdf,
// resume.log and the makefile rules the way tectonic 0.17 does; markers in the
// source choose a fault. Not a test file (node --test runs test/*.test.js).

const fs = require("node:fs");
const path = require("node:path");

const SCRIPT = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { process.stdout.write("Tectonic 9.9.9\\n"); process.exit(0); }
const cwd = process.cwd();
const input = argv[argv.length - 1];
const source = fs.readFileSync(input, "utf8");
// The limits this process runs under, which a child shell inherits: CPU seconds
// and virtual memory in KB.
const limits = require("child_process").execSync("ulimit -t; ulimit -v", { encoding: "utf8", shell: "/bin/sh" }).trim().split("\\n");
fs.appendFileSync(path.join(__dirname, "tex-calls.jsonl"), JSON.stringify({ argv, env: process.env, cwd,
  files: fs.readdirSync(cwd).sort(), fonts: fs.existsSync("fonts") ? fs.readdirSync("fonts").sort() : [], source, limits }) + "\\n");
const has = (m) => source.includes(m);
if (has("FAKE-SPIN")) for (;;) {}
if (has("FAKE-SLOW")) setTimeout(() => {}, 60000);
else setTimeout(run, has("FAKE-DELAY") ? 600 : 0);
function run() {
  if (has("FAKE-ABSOLUTE")) process.stderr.write("warning: accessing absolute path \`/proc/1/environ\`; build may not be reproducible in other environments\\n");
  if (has("FAKE-SYSTEM-FONT")) process.stderr.write("warning: accessing absolute path \`/System/Library/Fonts/Menlo.ttc\`; build may not be reproducible in other environments\\n");
  if (has("FAKE-LINE-7")) process.stderr.write("error: resume.tex:7: Undefined control sequence\\n");
  if (has("FAKE-OTHER-FILE")) process.stderr.write("error: some.sty:2: LaTeX Error\\n");
  if (has("FAKE-FAIL")) {
    fs.writeFileSync("resume.log", Array.from({ length: 200 }, (_, i) => "log line " + i + " " + "x".repeat(60)).join("\\n") +
      "\\n! Undefined control sequence.\\nl.3 " + cwd + "/resume.tex\\n");
    process.stderr.write("error: halted on potentially-recoverable error as specified\\n");
    process.exit(1);
  }
  const pages = has("FAKE-2PAGES") ? 2 : 1;
  const map = has("FAKE-U2010") ? "9 0 obj\\n<<>>\\nstream\\n1 beginbfchar\\n<014A> <2010>\\nendbfchar\\nendstream\\nendobj\\n" : "";
  fs.writeFileSync("resume.pdf", "%PDF-1.5\\n" + "1 0 obj <</Type/Page>> endobj\\n".repeat(pages) + map +
    (has("FAKE-HUGE") ? "x".repeat(6 * 1024 * 1024) : "") + "%%EOF\\n");
  fs.writeFileSync("resume.log", "ok\\n");
  const at = argv.indexOf("--makefile-rules");
  if (at >= 0) fs.writeFileSync(argv[at + 1], "resume.pdf resume.log : resume.tex \\\\\\n  fonts/Carlito-Regular.ttf" +
    (has("FAKE-DEP-OUTSIDE") ? " \\\\\\n  ../../etc/hosts" : "") + "\\n");
}
`;

// dir: where the script goes (made if needed); name: its file name.
function fakeEngine(dir, name = "fake-tectonic") {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, SCRIPT, { mode: 0o755 });
  const log = path.join(dir, "tex-calls.jsonl");
  return { bin, dir, calls: () => (fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

module.exports = { fakeEngine };
