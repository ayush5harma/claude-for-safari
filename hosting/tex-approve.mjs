#!/usr/bin/env node
// What a hub with PDF builds on will build (docs/APP-JOBS.md):
//
//   node hosting/tex-approve.mjs path/to/resume.tex
//
// prints BRIDGE_APP_TEX_PREAMBLES (the SHA-256 of everything before
// \begin{document}) and BRIDGE_APP_TEX_COMMANDS (the commands of the body) for
// that file. It exits 1, printing neither, when a hub would never build the
// file, and 2 when it cannot read it. It checks names, not what your preamble's
// own macros do with their arguments: read the preamble before you approve it.
import fs from "node:fs";
import tex from "../bridge/resume-tex.js";

const file = process.argv[2];
let source;
try {
  if (!file) throw new Error("no file given");
  source = fs.readFileSync(file, "utf8");
} catch (e) {
  process.stderr.write("tex-approve: " + e.message + "\nusage: node hosting/tex-approve.mjs path/to/resume.tex\n");
  process.exit(2);
}

const WHY = {
  document: () => "there is no \\begin{document}",
  "never-allowed": (c) => "\\" + c + " in the body: no hub builds it",
  symbol: (c) => "the control symbol \\" + c + " in the body",
  environment: (c) => "\\" + c + " in the body without a plain environment name",
  "line-break": () => "\\\\ directly before a letter in the body; put a space after it",
  caret: () => "^^ notation",
  "control-character": () => "a control character",
};
const seen = tex.inspectSource(source);
const refused = seen.problems.map(({ rule, command }) => WHY[rule](command));
const access = tex.fileAccess(source);
if (access.length) refused.push("the file uses " + access.join(", ") + ", which can read files or build command names");
if (refused.length) {
  process.stderr.write("tex-approve: a hub would not build " + file + ":\n" + refused.map((r) => "  " + r).join("\n") + "\n");
  process.exit(1);
}
process.stdout.write("BRIDGE_APP_TEX_PREAMBLES=" + seen.digest + "\nBRIDGE_APP_TEX_COMMANDS=" + seen.commands.join(",") + "\n");
