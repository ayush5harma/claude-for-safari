// The LaTeX side of the résumé jobs (bridge/resume-tex.js, docs/APP-JOBS.md):
// what a source may hold, the build step, and the build-time setup
// (bridge/tex-setup.js). No TeX is needed: a small Node script stands in for
// tectonic. Every document here is fictional (test/fixtures/resume.tex).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { execFileSync, spawnSync } = require("node:child_process");

const BRIDGE_DIR = path.join(__dirname, "..", "bridge");
const tex = require(path.join(BRIDGE_DIR, "resume-tex.js"));
const texSetup = require(path.join(BRIDGE_DIR, "tex-setup.js"));
const { fakeEngine } = require("./fake-tectonic.js");

const FIXTURE = fs.readFileSync(path.join(__dirname, "fixtures", "resume.tex"), "utf8");
const WARM = fs.readFileSync(path.join(BRIDGE_DIR, "tex-warm.tex"), "utf8");
const scratch = (t, name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-tex-" + name + "-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const doc = (body) => "\\documentclass{article}\n\\begin{document}\n" + body + "\n\\end{document}\n";

// ── What a source may hold ───────────────────────────────────────────────────
test("the fictional résumé and the warm-up sample use nothing that reads files", () => {
  assert.deepEqual(tex.fileAccess(FIXTURE), []);
  assert.deepEqual(tex.fileAccess(WARM), []);
  assert.deepEqual(tex.fileAccess(doc("\\input{glyphtounicode} \\makeatletter\\@ifundefined{x}{}{}\\@ifpackageloaded{y}{}{}\\makeatother")), []);
});

test("every route to a file read or a built command name is found", () => {
  const found = (body, name) => assert.ok(tex.fileAccess(doc(body)).includes(name),
    JSON.stringify(body) + " -> " + JSON.stringify(tex.fileAccess(doc(body))));
  found("\\input{/etc/passwd}", "\\input");
  found("\\input{../../proc/1/environ}", "\\input");
  found("\\input /etc/passwd", "\\input");
  found("\\input\\somewhere", "\\input");
  found("\\input%\n{/etc/passwd}", "\\input");
  found("\\let\\x\\input", "\\input");
  found("\\include{/etc/passwd}", "\\include");
  found("\\usepackage{../evil}", "\\usepackage");
  found("\\begin{input}{/etc/passwd}\\end{input}", "\\begin{input}");
  found("\\begin%\n {openin}", "\\begin{openin}");
  found("\\begin\\x", "\\begin");
  found("\\begin{in{}put}", "\\begin");
  found("\\begin{filecontents}{a.tex}x\\end{filecontents}", "\\begin{filecontents}");
  found("\\newread\\f\\openin\\f=/etc/passwd", "\\openin");
  found("\\read\\f to\\x", "\\read");
  found("\\readline\\f to\\x", "\\readline");
  found("\\openout\\f=x.tex", "\\openout");
  found("\\immediate\\write18{id}", "\\immediate");
  found("\\write18{id}", "\\write");
  found("\\catcode`\\|=0", "\\catcode");
  found("\\csname openin\\endcsname", "\\csname");
  found("^^5cinput{x}", "^^");
  found("\\scantokens{x}", "\\scantokens");
  found("\\special{pdf:fstream @x (/etc/passwd)}", "\\special");
  found("\\ExplSyntaxOn", "\\ExplSyntaxOn");
  found("\\UseName{openin}", "\\UseName");
  found("\\csuse{openin}", "\\csuse");
  found("\\filedump length 9{/etc/passwd}", "\\filedump");
  found("\\makeatletter\\@input{/etc/passwd}", "\\@input");
  found("\\makeatletter\\@@input /etc/passwd", "\\@@input");
  found("\\makeatletter\\@nameuse{openin}", "\\@nameuse");
  // Without \makeatletter TeX reads "\input" and then "@...".
  found("\\input@{/etc/passwd}", "\\input");
  found("\\openin@=/etc/passwd", "\\openin");
  // A % is not always a comment: inside \href and \url it is a character, so
  // what follows on the line still runs.
  found("\\href{a%b}{c} \\openin\\f=/etc/passwd", "\\openin");
  found("100\\% \\openin\\f=x", "\\openin");
});

// Each of these passed an earlier version that allowed \input with a literal
// file name, or missed a spelling; the second and the fourth were seen to read
// a file outside the folder with the real engine (2026-12-27).
test("an input command cannot be borrowed by another macro, whatever it names", () => {
  const found = (body, name) => assert.ok(tex.fileAccess(doc(body)).includes(name),
    JSON.stringify(body) + " -> " + JSON.stringify(tex.fileAccess(doc(body))));
  found("\\let\\x\\input{a}\\x{../../secret}", "\\input");
  found("\\def\\y#1{\\let\\z#1}\\y\\input{a}\\z{../../secret}", "\\input");
  found("\\input{custom-commands}", "\\input");
  found("\\input{glyphtounicode.tex}", "\\input");
  found("\\InputIfFileExists{a}{}{}", "\\InputIfFileExists");
  found("\\newcommand\\b{\\begin}\\b{input}{../../secret}", "\\begin");
  found("\\csexpandonce{input}{../../secret}", "\\csexpandonce");
  found("\\XeTeXpicfile ../../secret", "\\XeTeXpicfile");
  found("\\makeatletter\\@onefilewithoptions{../../secret}[][]{}", "\\@onefilewithoptions");
  found("\\makeatletter\\def\\q{\\@include}", "\\@include");
  found("\\makeatletter\\pdf@filedump", "\\pdf@filedump");
  found("\\makeatletter\\etex@csname", "\\etex@csname");
});

test("the one allowed input, glyphtounicode, is blanked in the copy that is built", async (t) => {
  const fake = fakeEngine(scratch(t, "blank"));
  const engine = tex.findEngine({ bin: fake.bin, dir: BRIDGE_DIR, env: {} });
  const source = "% FAKE\n\\ifPDFTeX\\input{ glyphtounicode }\\fi\n\\let\\x\\input{glyphtounicode}\n";
  assert.equal((await build(engine, source)).ok, true);
  const built = fake.calls().at(-1).source;
  assert.ok(!built.includes("\\input"), built);
  assert.equal(built, "% FAKE\n\\ifPDFTeX\\relax{}\\fi\n\\let\\x\\relax{}\n");
});

test("new control sequences: a rewrite that only reorders and rewords passes", () => {
  const { body } = tex.splitDocument(FIXTURE);
  const lines = body.split("\n");
  const items = lines.map((l, i) => (l.trim().startsWith("\\item Built") ? i : -1)).filter((i) => i >= 0);
  [lines[items[0]], lines[items[0] + 1]] = [lines[items[0] + 1], lines[items[0]]];
  const reworded = lines.join("\n").replace("answers in under 40 ms", "replies within 40 ms")
    .replace("Software engineer with eight years", "Engineer (8 years) \\textbf{focused on R\\&D}, up 30\\%, \\$1 a user, C\\# and snake\\_case,");
  assert.deepEqual(tex.newControl(FIXTURE, reworded), []);
});

test("new control sequences: each trick is named", () => {
  const { body } = tex.splitDocument(FIXTURE);
  const added = (extra) => tex.newControl(FIXTURE, body.replace("\\sectionhead{Summary}", "\\sectionhead{Summary}\n" + extra));
  assert.deepEqual(added("\\csname input\\endcsname{x}"), ["\\csname", "\\endcsname"]);
  assert.deepEqual(added("^^5cinput{x}"), ["^^"]);
  assert.deepEqual(added("Grew revenue 40\\%\n\\openin\\f=x"), ["\\openin", "\\f"]);
  assert.deepEqual(added("a line \\\\% comment\n\\openin x"), ["\\openin"]);
  assert.deepEqual(added("% a comment\n% \\immediate\\write18{id}"), ["\\immediate", "\\write"]);
  assert.deepEqual(added("\\href{a%b}{c}\\newpage"), ["\\newpage"]);
  assert.deepEqual(added("\\input{secret}"), [], "the preamble already uses it, so the file-access rule is what judges its use");
  for (const name of ["openin", "write", "immediate", "catcode", "read"]) assert.deepEqual(added("\\" + name), ["\\" + name]);
  assert.deepEqual(added("\\begin{input}{x}\\end{input}"), ["\\begin{input}"]);
  assert.deepEqual(added("\\begin{center}x\\end{center}"), [], "an environment the document already uses");
  assert.deepEqual(added("\\begin{quote}x\\end{quote}"), ["\\begin{quote}"]);
  assert.equal(added("\\a\\b\\c\\d\\e\\f\\g").length, 5, "at most five names");
});

test("a command the old document only mentions in a comment may stay in a comment but not come alive", () => {
  const old = doc("% \\newpage\n\\textbf{x}");
  const body = (s) => tex.splitDocument(doc(s)).body;
  assert.deepEqual(tex.newControl(old, body("% \\newpage\n\\textbf{y}")), []);
  assert.deepEqual(tex.newControl(old, body("\\newpage\n\\textbf{y}")), ["\\newpage"]);
});

test("the preamble ends at the first live \\begin{document}", () => {
  const src = "% \\begin{document} in a comment\n\\documentclass{article}\n\\begin {document}\nbody\n\\end{document}\n";
  const split = tex.splitDocument(src);
  assert.equal(split.preamble, "% \\begin{document} in a comment\n\\documentclass{article}\n\\begin {document}");
  assert.equal(split.preamble + split.body, src);
  assert.equal(tex.splitDocument("\\documentclass{article}\nno body"), null);
});

// ── Links a rewrite adds ─────────────────────────────────────────────────────
test("a link or address that is in neither the source nor the facts is found", () => {
  const known = FIXTURE + "\nFacts: portfolio at https://www.verne.example.net/work/ and GitHub github.com/asha-v. Ada_1@example.org";
  const added = (extra) => tex.newAddresses(known, tex.splitDocument(inBody(extra)).body);
  assert.deepEqual(tex.newAddresses(known, tex.splitDocument(FIXTURE).body), []);
  for (const fine of ["verne.example.net/work", "\\href{https://github.com/asha-v}{code}", "\\url{https://github.com/asha-v}",
    "mailto:ada\\_1@example.org", "\\href{mailto:asha.verne@example.com}{write}", "EXAMPLE.COM/asha.",
    "Node.js, B.Tech, e.g. CI/CD and Node.js/TypeScript; 2.4 s to 1.1 s. A/B testing.", "up 40\\% \\textbar{} C\\#"]) {
    assert.deepEqual(added(fine), [], fine);
  }
  for (const [extra, address] of [
    ["\\href{https://evil.example/x}{example.com/asha}", "evil.example/x"],
    ["\\href {https://example.com/asha?ref=1}{profile}", "example.com/asha?ref=1"],
    ["\\href%\n{run:calc}{x}", "run:calc"],
    ["\\href[pdfnewwindow]{file:/etc/x}{x}", "file:/etc/x"],
    ["\\href{evil}{x}", "evil"],
    ["\\url|evil.example|", "evil.example"],
    ["\\url{https://evil.example/{a}}", "evil.example/{a}"],
    ["% \\href{https://evil.example}{x}", "evil.example"],
    ["see evil.com today", "evil.com"],
    ["see www.evil.zz today", "evil.zz"],
    ["see evil.zz/path", "evil.zz/path"],
    ["ftp://files.example.net", "ftp://files.example.net"],
    ["https://github.com/asha-v-fake", "github.com/asha-v-fake"],
    ["write to hr@evil.example now", "hr@evil.example"],
    ["Email:hr@evil.zz", "hr@evil.zz"],
    ["ev{}il.co\\-m", "evil.com"],
    ["\u0435vil.com", "\u0435vil.com"],
  ]) assert.ok(added(extra).includes(address), extra + " -> " + JSON.stringify(added(extra)));
});

test("an option of \\href cannot hide where the link goes", () => {
  const known = FIXTURE + "\nSite: https://verne.example.net";
  const added = (extra) => tex.newAddresses(known, tex.splitDocument(inBody(extra)).body);
  const site = "https://verne.example.net";
  for (const [extra, address] of [
    ["\\href[pdfnewwindow={]{" + site + "}}]{https:other.example}{verne.example.net}", "https:other.example"],
    ["\\href[pdfnewwindow={]{" + site + "}}]{run:calc}{verne.example.net}", "run:calc"],
    ["\\href[a=\\{]{run:calc}{\\}x}]{" + site + "}", "run:calc"],
    ["\\href[a=% {\n]{run:calc}{x}}]{" + site + "}", "run:calc"],
  ]) assert.ok(added(extra).includes(address), extra + " -> " + JSON.stringify(added(extra)));
  // Longer than what is read: the part that was read must not vouch for the rest.
  for (const extra of ["\\href{" + site + "{}".repeat(1100) + "@other.example}{x}", "\\href[" + "a".repeat(3000) + "]{" + site + "}{x}"]) {
    assert.notDeepEqual(added(extra), [], extra.slice(0, 40));
  }
  assert.deepEqual(added("\\href[pdfnewwindow]{" + site + "}{x} \\href[a={]}]{mailto:asha.verne@example.com}{y}"), []);
});

test("a link the source does not have must be https or mail, one it has may stay as it is", () => {
  const known = inBody("\\href{http://old.example.com/a}{a} \\url{verne.example.net/cv}") + "\nSite: https://verne.example.net/work";
  const added = (extra) => tex.newAddresses(known, extra);
  assert.deepEqual(added("\\href{http://old.example.com/a}{b} \\url{verne.example.net/cv}"), []);
  assert.deepEqual(added("\\href{https://verne.example.net/work}{w} \\url{https://old.example.com/a}"), []);
  for (const target of ["http://verne.example.net/work", "verne.example.net/work", "//verne.example.net/work",
    "ftp://verne.example.net/work"]) {
    assert.ok(added("\\href{" + target + "}{w}").includes(target), target + " -> " + JSON.stringify(added("\\href{" + target + "}{w}")));
  }
});

test("a long run of blanks in a package name does not stall the hub", () => {
  const started = performance.now();
  assert.notDeepEqual(tex.fileAccess("\\documentclass{article}\\usepackage{a" + " ".repeat(59950) + "!}"), []);
  assert.ok(performance.now() - started < 200, Math.round(performance.now() - started) + " ms");
  assert.deepEqual(tex.fileAccess("\\usepackage{a , b ,  }"), []);
  assert.notDeepEqual(tex.fileAccess("\\usepackage{a,,}"), []);
});

test("looking for links stays quick on the largest hostile text", () => {
  const started = Date.now();
  for (const text of ["\\href{", "\\href[", "\\href[%", "a.", "a", "a@", "\\url|", "://"]) {
    const big = text.repeat(Math.ceil(60000 / text.length));
    tex.newAddresses(big, big);
  }
  for (const text of [" ", "\\begin{"]) tex.inspectSource("\\begin{document}" + text.repeat(Math.ceil(60000 / text.length)) + "x");
  assert.ok(Date.now() - started < 10000, Date.now() - started + " ms");
});

// ── What an operator approved ────────────────────────────────────────────────
// The list of what may be built is positive: a preamble byte for byte (up to
// line endings and trailing blanks) and the command names of the body.
const APPROVED = tex.inspectSource(FIXTURE);
const approval = (over = {}) => ({ preambles: new Set([APPROVED.digest]), commands: new Set(APPROVED.commands), ...over });
const inBody = (extra, src = FIXTURE) => src.replace("\\sectionhead{Summary}", () => "\\sectionhead{Summary}\n" + extra);
const verdict = (src, ok = approval()) => {
  const { source, ...why } = tex.approveSource(src, ok);
  return source === undefined ? why : "approved";
};

test("the approved résumé is approved, whatever its line endings and trailing blanks", () => {
  assert.equal(verdict(FIXTURE), "approved");
  assert.match(APPROVED.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(APPROVED.problems, []);
  const windows = FIXTURE.replace(/\n/g, " \t\r\n");
  assert.equal(verdict(windows), "approved");
  assert.equal(tex.approveSource(windows, approval()).source, FIXTURE, "what is built is what was checked");
  const preamble = FIXTURE.slice(0, FIXTURE.indexOf("\\begin{document}"));
  assert.equal(APPROVED.digest, crypto.createHash("sha256").update(preamble).digest("hex"));
});

test("nothing is approved without a list, with another preamble or without a document", () => {
  assert.deepEqual(verdict(FIXTURE, approval({ preambles: new Set() })), { rule: "preamble" });
  assert.deepEqual(verdict(FIXTURE.replace("margin=14mm", "margin=13mm")), { rule: "preamble" });
  assert.deepEqual(verdict(FIXTURE.replace("\\begin{document}", "\\relax\n\\begin{document}")), { rule: "preamble" });
  assert.deepEqual(verdict("\\documentclass{article}\nno body\n"), { rule: "document" });
});

test("a body command that is not on the list is named", () => {
  assert.deepEqual(verdict(inBody("\\newpage")), { rule: "command", command: "newpage" });
  assert.deepEqual(verdict(inBody("% \\newpage")), { rule: "command", command: "newpage" }, "comments are read too");
  assert.deepEqual(verdict(inBody("\\begin{quote}x\\end{quote}")), { rule: "command", command: "quote" });
  assert.equal(verdict(inBody("\\textbf{R\\&D} 30\\% \\$1 C\\# a\\_b \\{x\\} a\\,b\\;c\\!d\\/e\\-f\\ g\\\ng\\\th \\\\ end")), "approved");
});

test("a command no hub builds is refused even when the operator lists it", () => {
  const words = ["input", "include", "openin", "openout", "read", "write", "immediate", "csname", "expandafter", "catcode",
    "def", "edef", "gdef", "xdef", "let", "futurelet", "makeatletter", "usepackage", "RequirePackage", "documentclass",
    "special", "pdfextension", "directlua", "XeTeXdefaultencoding", "XeTeXinputencoding", "lstinputlisting", "VerbatimInput",
    "verbatiminput", "filecontents", "newcommand", "renewcommand", "providecommand", "DeclareRobustCommand",
    "newenvironment", "font", "fontspec", "setmainfont", "includegraphics", "RequirePackageWithOptions",
    "LoadClassWithOptions", "InputIfFileExists", "scantokens", "filedump"];
  for (const word of words) {
    const ok = approval({ commands: new Set([...APPROVED.commands, word]) });
    assert.deepEqual(verdict(inBody("\\" + word), ok), { rule: "never-allowed", command: word }, word);
    assert.deepEqual(verdict(inBody("\\begin{" + word + "}x"), ok), { rule: "never-allowed", command: word }, word);
  }
  for (const name of ["@input", "declare@file@substitution", "textbf@"]) {
    assert.deepEqual(verdict(inBody("\\" + name)), { rule: "never-allowed", command: name }, name);
  }
});

test("the spellings that could slip a command past the list are refused", () => {
  const rule = (extra, ok) => (verdict(inBody(extra), ok) || {}).rule;
  assert.equal(rule("^^5cinput{x}"), "caret");
  assert.equal(rule("% ^^M"), "caret");
  for (const c of ["\u0000", "\u0001", "\u000c", "\u001b", "\u007f"]) assert.equal(rule("a" + c + "b"), "control-character");
  // \begin{x} runs \x, so the name is held to the list, literal and plain.
  const all = approval({ commands: new Set([...APPROVED.commands, "quote"]) });
  for (const extra of ["\\begin{begin}{input}{x}", "\\begin{end}{input}", "\\begin{\\item}", "\\begin%\n{center}",
    "\\begin{cen{}ter}", "\\begin\\item", "\\end{end}"]) assert.equal(rule(extra, all), "environment", extra);
  assert.equal(verdict(inBody("\\begin {quote}x\\end\n{quote*}"), all), "approved");
  for (const extra of ["\\'e", "\\`e", "\\^e", "\\[x\\]", "\\:"]) assert.equal(rule(extra), "symbol", extra);
  // XeTeX reads any Unicode letter as part of a command name.
  assert.equal(rule("\\textbf\u00e9"), "never-allowed");
  // "\\input" is a line break and a word, unless something before it read the
  // first backslash as an ordinary character: then it is \input. So a letter
  // may not follow "\\" at all.
  assert.equal(rule("one\\\\textbf"), "line-break");
  assert.equal(rule("\\textbar\\par\\\\input{x}"), "line-break");
});

test("an approval is read from the two settings as written", () => {
  const got = tex.parseApproval(" " + "AB".repeat(32) + ",nonsense,, " + "c".repeat(64), "begin, end,\\item,no-such,x y,");
  assert.deepEqual([...got.preambles], ["ab".repeat(32), "c".repeat(64)]);
  assert.deepEqual([...got.commands], ["begin", "end"]);
  assert.deepEqual([...tex.parseApproval(undefined, undefined).preambles], []);
});

test("tex-approve prints the two settings for a file, and refuses one a hub would never build", (t) => {
  const dir = scratch(t, "approve");
  const helper = path.join(__dirname, "..", "hosting", "tex-approve.mjs");
  const approve = (name, source) => {
    const file = path.join(dir, name);
    if (source !== null) fs.writeFileSync(file, source);
    return spawnSync(process.execPath, [helper, file], { encoding: "utf8" });
  };
  const good = approve("good.tex", FIXTURE);
  assert.equal(good.status, 0, good.stderr);
  const lines = good.stdout.trim().split("\n");
  assert.deepEqual(lines, ["BRIDGE_APP_TEX_PREAMBLES=" + APPROVED.digest,
    "BRIDGE_APP_TEX_COMMANDS=" + APPROVED.commands.join(",")]);
  const [preambles, commands] = lines.map((l) => l.slice(l.indexOf("=") + 1));
  assert.equal(verdict(FIXTURE, tex.parseApproval(preambles, commands)), "approved");

  const bad = approve("bad.tex", inBody("\\input{x} \\def\\y{} \\'e"));
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "", "no settings to paste");
  for (const part of ["\\input", "\\def", "\\'"]) assert.ok(bad.stderr.includes(part), part + "\n" + bad.stderr);
  // The hub's other check, on the whole file, applies to the preamble too.
  const openin = approve("openin.tex", FIXTURE.replace("\\begin{document}", "\\openin1=x\n\\begin{document}"));
  assert.equal(openin.status, 1);
  assert.match(openin.stderr, /openin/);
  assert.equal(approve("absent.tex", null).status, 2);
  assert.equal(spawnSync(process.execPath, [helper], { encoding: "utf8" }).status, 2);
});

// ── Reading the built PDF ────────────────────────────────────────────────────
const pdfWith = (objects) => Buffer.concat([Buffer.from("%PDF-1.5\n"), ...objects, Buffer.from("%%EOF\n")]);
const stream = (n, dict, data) => {
  const z = zlib.deflateSync(Buffer.from(data));
  return Buffer.concat([Buffer.from(n + " 0 obj\n<<" + dict + "/Filter/FlateDecode/Length " + z.length + ">>\nstream\n"), z,
    Buffer.from("\nendstream\nendobj\n")]);
};

test("pages are counted from the PDF's page objects, inside object streams too", () => {
  const packed = pdfWith([stream(1, "/Type/ObjStm/N 3/First 12",
    "2 0 3 40 4 80 <</Type/Pages/Count 2>> <</Type/Page/Parent 2 0 R>> <</Type /Page/Parent 2 0 R>>")]);
  assert.deepEqual(tex.pdfFacts(packed), { pages: 2, u2010: false });
  const plain = pdfWith([Buffer.from("1 0 obj <</Type/Pages/Count 1>> endobj 2 0 obj <</Type/Page>> endobj\n")]);
  assert.deepEqual(tex.pdfFacts(plain), { pages: 1, u2010: false });
});

test("a ToUnicode map that reads a hyphen back as U+2010 is noticed", () => {
  const map = (to) => pdfWith([Buffer.from("2 0 obj <</Type/Page>> endobj\n"),
    stream(3, "", "1 beginbfchar\n<014A> <" + to + ">\nendbfchar")]);
  assert.equal(tex.pdfFacts(map("2010")).u2010, true);
  assert.equal(tex.pdfFacts(map("002D")).u2010, false);
});

// ── The build step, with the stand-in engine ─────────────────────────────────
const build = (engine, source, over = {}) => tex.buildPdf(engine, source,
  { env: { PATH: process.env.PATH, HOME: os.homedir(), BRIDGE_TOKEN: "t", BRIDGE_APP_TOKEN: "a", CLAUDE_CODE_OAUTH_TOKEN: "c",
    CODEX_API_KEY: "k", SECRET_THING: "s" }, ...over });

test("a build runs in its own empty folder with the fonts, a scrubbed environment and untrusted input, then removes it", async (t) => {
  const fake = fakeEngine(scratch(t, "ok"));
  const engine = tex.findEngine({ bin: fake.bin, dir: BRIDGE_DIR, env: {} });
  assert.equal(engine.version, "tectonic 9.9.9");
  const got = await build(engine, FIXTURE);
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.pages, 1);
  assert.deepEqual(got.warnings, []);
  assert.match(got.pdf.toString("latin1"), /^%PDF/);
  const call = fake.calls().at(-1);
  assert.ok(call.argv.includes("--untrusted"));
  assert.ok(!call.argv.includes("--only-cached"), "no warm cache here");
  assert.ok(!call.argv.join(" ").includes("shell-escape"));
  assert.equal(call.env.TECTONIC_UNTRUSTED_MODE, "1");
  for (const k of Object.keys(call.env)) assert.ok(!/BRIDGE|CLAUDE|CODEX|SECRET/.test(k), k + " reached the engine");
  assert.deepEqual(call.files, ["fonts", "fonts.conf", "resume.tex"]);
  assert.deepEqual(call.fonts, tex.FONTS.slice().sort());
  assert.equal(tex.FONTS.length, 8);
  assert.equal(fs.existsSync(call.cwd), false, "the build folder is removed");
});

test("no engine, a broken one or missing fonts means no engine; PATH is never searched", (t) => {
  const dir = scratch(t, "none");
  assert.equal(tex.findEngine({ dir, env: { PATH: dir } }), null);
  assert.equal(tex.findEngine({ bin: path.join(dir, "nope"), dir: BRIDGE_DIR, env: {} }), null);
  const broken = path.join(dir, "broken");
  fs.writeFileSync(broken, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  assert.equal(tex.findEngine({ bin: broken, dir: BRIDGE_DIR, env: {} }), null);
  const fake = fakeEngine(path.join(dir, "bin"), "tectonic");
  assert.equal(tex.findEngine({ bin: fake.bin, dir, env: {} }), null, "no fonts folder");
  assert.equal(tex.findEngine({ dir: BRIDGE_DIR, env: { PATH: path.join(dir, "bin") + ":" + process.env.PATH } }), null,
    "a tectonic that merely is on PATH is not used");
});

// ── The warm-up ──────────────────────────────────────────────────────────────
const chain = (t, dir, over = {}) => {
  const lines = [];
  const c = tex.createToolchain({ dir, env: { PATH: process.env.PATH, HOME: os.homedir() }, tmpRoot: scratch(t, "tmp"),
    log: (l) => lines.push(l), retryMs: 1, ...over });
  return { c, lines };
};
function hubDir(t, name) {
  const dir = scratch(t, name);
  fs.cpSync(path.join(BRIDGE_DIR, "fonts"), path.join(dir, "fonts"), { recursive: true });
  fs.copyFileSync(path.join(BRIDGE_DIR, "tex-warm.tex"), path.join(dir, "tex-warm.tex"));
  return dir;
}

test("the cache is filled in the background: a sample built online, then from the cache alone, and only then ready", async (t) => {
  const dir = hubDir(t, "warm");
  const fake = fakeEngine(path.join(dir, "vendor"), "tectonic");
  const { c, lines } = chain(t, dir);
  assert.equal(c.state(), "warming", "the hub does not wait for it");
  assert.equal(await c.settled(), "ready");
  const [online, offline] = fake.calls();
  assert.ok(!online.argv.includes("--only-cached") && offline.argv.includes("--only-cached"));
  assert.equal(online.source, WARM);
  assert.ok(online.env.TECTONIC_CACHE_DIR && !online.env.TECTONIC_CACHE_DIR.startsWith(dir), "the cache is temporary storage, not the app");
  assert.ok(lines.some((l) => /^tex: sample built in .*resume-update and resume-compile are on/.test(l)), lines.join("\n"));
  assert.equal((await tex.buildPdf(c.engine(), FIXTURE, {})).ok, true);
  assert.ok(fake.calls().at(-1).argv.includes("--only-cached"), "a build after the warm-up never downloads");
});

test("a cache shipped beside the engine is checked and used without any download", async (t) => {
  const dir = hubDir(t, "inslug");
  const fake = fakeEngine(path.join(dir, "vendor"), "tectonic");
  fs.mkdirSync(path.join(dir, "vendor", "tex-cache"));
  fs.writeFileSync(path.join(dir, "vendor", "tex-cache", ".warm"), "ok\n");
  const { c } = chain(t, dir);
  assert.equal(await c.settled(), "ready");
  assert.equal(fake.calls().length, 1);
  assert.ok(fake.calls()[0].argv.includes("--only-cached"));
  assert.equal(fake.calls()[0].env.TECTONIC_CACHE_DIR, path.join(dir, "vendor", "tex-cache"));
});

test("a warm-up that fails is retried, reported, and tried again later when asked", async (t) => {
  const dir = hubDir(t, "warmfail");
  const fake = fakeEngine(path.join(dir, "vendor"), "tectonic");
  fs.appendFileSync(path.join(dir, "tex-warm.tex"), "% FAKE-FAIL\n");
  const { c, lines } = chain(t, dir, { cooldownMs: 0 });
  assert.equal(await c.settled(), "failed");
  assert.equal(fake.calls().length, 3, "three attempts");
  assert.ok(lines.some((l) => /^tex: the sample did not build/.test(l)), lines.join("\n"));
  fs.copyFileSync(path.join(BRIDGE_DIR, "tex-warm.tex"), path.join(dir, "tex-warm.tex"));
  c.ensure();
  assert.equal(await c.settled(), "ready");
});

test("a package cache folder that another user owns, or a link in its place, is refused", async (t) => {
  const dir = hubDir(t, "owner");
  const fake = fakeEngine(path.join(dir, "vendor"), "tectonic");
  const mine = scratch(t, "mine");
  const linked = path.join(scratch(t, "linked"), "cache");
  fs.symlinkSync(mine, linked);
  const theirs = process.getuid() === 0 ? [] : ["/usr"];   // owned by root
  for (const folder of [linked, ...theirs]) {
    const { c, lines } = chain(t, dir, { env: { PATH: process.env.PATH, HOME: os.homedir(), TECTONIC_CACHE_DIR: folder } });
    assert.equal(await c.settled(), "failed", folder);
    assert.ok(lines.some((l) => /cache folder is not a folder of this user's own/.test(l)), lines.join("\n"));
  }
  assert.equal(fake.calls().length, 0, "nothing was built from it");
  const ok = chain(t, dir, { env: { PATH: process.env.PATH, HOME: os.homedir(), TECTONIC_CACHE_DIR: mine } });
  assert.equal(await ok.c.settled(), "ready");
});

test("a failed build returns the last lines of the log, bounded", async (t) => {
  const fake = fakeEngine(scratch(t, "fail"));
  const engine = tex.findEngine({ bin: fake.bin, dir: BRIDGE_DIR, env: {} });
  const got = await build(engine, FIXTURE + "% FAKE-FAIL");
  assert.equal(got.ok, false);
  assert.equal(got.kind, "compile");
  assert.ok(got.log.length <= 2000 && got.log.split("\n").length <= 40, got.log);
  assert.match(got.log, /! Undefined control sequence/);
  assert.ok(!got.log.includes(fake.calls().at(-1).cwd), "the build folder's path is not in the log");
  assert.equal(got.line, 3);
  assert.equal(fs.existsSync(fake.calls().at(-1).cwd), false);
});

test("the line a build failed on is a line of the source, or unknown", async (t) => {
  const fake = fakeEngine(scratch(t, "line"));
  const engine = tex.findEngine({ bin: fake.bin, dir: BRIDGE_DIR, env: {} });
  const line = async (source) => (await build(engine, source)).line;
  assert.equal(await line(FIXTURE + "% FAKE-FAIL FAKE-LINE-7"), 7, "the engine's own line for the source");
  assert.equal(await line(FIXTURE + "% FAKE-FAIL FAKE-OTHER-FILE"), null, "a line of another file says nothing");
  assert.equal(await line("% FAKE-FAIL"), null, "l.3 is past the end of this source");
});

test("a build is stopped at its time limit and refused over its size limit", async (t) => {
  const fake = fakeEngine(scratch(t, "limits"));
  const engine = tex.findEngine({ bin: fake.bin, dir: BRIDGE_DIR, env: {} });
  const slow = await build(engine, FIXTURE + "% FAKE-SLOW", { timeoutMs: 400 });
  assert.equal(slow.ok, false);
  assert.match(slow.log, /took longer than 0.4 s/);
  const big = await build(engine, FIXTURE + "% FAKE-HUGE");
  assert.equal(big.ok, false);
  assert.match(big.log, /larger than 5 MB/);
});

test("a build is bounded in CPU time, and in memory once it builds from the cache alone", async (t) => {
  const fake = fakeEngine(scratch(t, "bounds"));
  const engine = tex.findEngine({ bin: fake.bin, dir: BRIDGE_DIR, env: {} });
  const started = Date.now();
  const spin = await build(engine, FIXTURE + "% FAKE-SPIN", { cpuSeconds: 1, timeoutMs: 60000 });
  assert.equal(spin.ok, false);
  assert.equal(spin.kind, "compile");
  assert.ok(Date.now() - started < 30000, "stopped by the CPU limit, well before the clock's");

  assert.equal((await build(engine, FIXTURE)).ok, true);
  assert.equal(fake.calls().at(-1).limits[0], String(tex.BUILD.maxCpuSeconds));
  assert.equal(fake.calls().at(-1).limits[1], "unlimited", "a download may need many threads");
  assert.equal((await build({ ...engine, onlyCached: true }, FIXTURE)).ok, true, "a normal one-page résumé builds within both");
  // macOS refuses to set this limit (measured 2026-12-27); Linux, where the hub runs, sets it.
  assert.equal(fake.calls().at(-1).limits[1], process.platform === "linux" ? String(tex.BUILD.maxMemoryKb) : "unlimited");
});

test("a build that read a file outside its folder is refused, whatever the engine's exit; a system font is not", async (t) => {
  const fake = fakeEngine(scratch(t, "escape"));
  const engine = tex.findEngine({ bin: fake.bin, dir: BRIDGE_DIR, env: {} });
  for (const marker of ["FAKE-ABSOLUTE", "FAKE-ABSOLUTE FAKE-FAIL", "FAKE-DEP-OUTSIDE"]) {
    const got = await build(engine, FIXTURE + "% " + marker);
    assert.equal(got.ok, false, marker);
    assert.equal(got.kind, "unsafe", marker);
    assert.equal(got.log, "", "nothing the file held comes back");
  }
  const font = await build(engine, FIXTURE + "% FAKE-SYSTEM-FONT");
  assert.equal(font.ok, true, JSON.stringify(font));
});

test("a PDF whose hyphens read as U+2010 is returned with the warning", async (t) => {
  const fake = fakeEngine(scratch(t, "hyphen"));
  const engine = tex.findEngine({ bin: fake.bin, dir: BRIDGE_DIR, env: {} });
  const got = await build(engine, FIXTURE + "% FAKE-U2010");
  assert.deepEqual(got.warnings, ["Hyphens in the PDF text were not normalised."]);
});

// ── Build-time setup (bridge/tex-setup.js) ───────────────────────────────────
// The stage the deploy makes, with a tarball holding the stand-in engine where
// the tectonic release would be.
function setupStage(t, name) {
  const dir = hubDir(t, name);
  const fake = fakeEngine(path.join(dir, "release"), "tectonic");
  execFileSync("tar", ["-czf", path.join(dir, "t.tar.gz"), "-C", path.join(dir, "release"), "tectonic"]);
  const archive = fs.readFileSync(path.join(dir, "t.tar.gz"));
  const lines = [];
  const opts = { dir, url: "https://releases.example/t.tar.gz", sha256: crypto.createHash("sha256").update(archive).digest("hex"),
    download: async () => archive, log: (l) => lines.push(l), retryMs: 1 };
  return { dir, fake, lines, opts };
}
const marker = (dir) => path.join(dir, "vendor", "tex-cache", ".warm");

test("setup verifies the download and ships the engine alone by default", async (t) => {
  const { dir, lines, opts } = setupStage(t, "setup");
  await texSetup.setup(opts);
  assert.equal(tex.findEngine({ dir, env: {} }).bin, path.join(dir, "vendor", "tectonic"));
  assert.equal(fs.existsSync(path.join(dir, "vendor", "tex-cache")), false, "no cache in the slug");
  assert.equal(fs.existsSync(path.join(dir, "vendor", "tectonic.tar.gz")), false, "the archive is not left behind");
  for (const pattern of [/^tex-setup: sha256 verified/, /^tex-setup: tectonic 9\.9\.9/, /^tex-setup: no package cache in the slug/,
    /^tex-setup: done/]) assert.ok(lines.some((l) => pattern.test(l)), pattern + "\n" + lines.join("\n"));
});

test("setup can put a warm cache in the slug when asked", async (t) => {
  const { dir, lines, opts } = setupStage(t, "setupcache");
  await texSetup.setup({ ...opts, cacheInSlug: true });
  assert.ok(fs.existsSync(marker(dir)));
  assert.ok(lines.some((l) => /^tex-setup: package cache in the slug: /.test(l)), lines.join("\n"));
});

test("the build-time setup downloads nothing unless BRIDGE_APP_TEX is 1", (t) => {
  const dir = scratch(t, "skip");
  for (const f of ["tex-setup.js", "resume-tex.js"]) fs.copyFileSync(path.join(BRIDGE_DIR, f), path.join(dir, f));
  const out = execFileSync(process.execPath, [path.join(dir, "tex-setup.js")],
    { env: { PATH: process.env.PATH, BRIDGE_APP_TEX_CACHE_IN_SLUG: "1" }, encoding: "utf8" });
  assert.match(out, /^tex-setup: skipped/);
  assert.equal(fs.existsSync(path.join(dir, "vendor")), false);
});

test("setup fails loudly on a checksum mismatch, a failed download or a sample that does not build", async (t) => {
  const bad = setupStage(t, "sum");
  await assert.rejects(texSetup.setup({ ...bad.opts, sha256: "0".repeat(64) }), /sha256 mismatch/);
  assert.equal(fs.existsSync(path.join(bad.dir, "vendor", "tectonic")), false, "nothing unverified is unpacked");

  const gone = setupStage(t, "gone");
  let tries = 0;
  await assert.rejects(texSetup.setup({ ...gone.opts, download: async () => { tries += 1; throw new Error("HTTP 503"); } }),
    /download failed.*HTTP 503/);
  assert.ok(tries > 1, "retried");

  const sample = setupStage(t, "sample");
  fs.appendFileSync(path.join(sample.dir, "tex-warm.tex"), "% FAKE-FAIL\n");
  await assert.rejects(texSetup.setup({ ...sample.opts, cacheInSlug: true }), /the sample did not build/);
  assert.equal(fs.existsSync(marker(sample.dir)), false);
});

test("the pinned release is the static x86_64 Linux build with a SHA-256 written down", () => {
  assert.match(texSetup.RELEASE.url,
    /^https:\/\/github\.com\/tectonic-typesetting\/tectonic\/releases\/download\/tectonic%40(\d+\.\d+\.\d+)\/tectonic-\1-x86_64-unknown-linux-musl\.tar\.gz$/);
  assert.match(texSetup.RELEASE.sha256, /^[0-9a-f]{64}$/);
});

// ── Deploy ───────────────────────────────────────────────────────────────────
test("the deploy stages what a build needs and runs the setup at build time", () => {
  const sh = fs.readFileSync(path.join(__dirname, "..", "hosting", "deploy-heroku.sh"), "utf8");
  for (const f of ["resume-tex.js", "tex-setup.js", "tex-warm.tex", "fonts"]) assert.ok(sh.includes(f), f);
  // Both installers copy app-jobs.js, which does not load without resume-tex.js.
  const vm = fs.readFileSync(path.join(__dirname, "..", "hosting", "setup-bridge-server.sh"), "utf8");
  assert.match(vm, /install .*resume-tex\.js/);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "hosting", "heroku", "package.json"), "utf8"));
  assert.equal(pkg.scripts["heroku-postbuild"], "node tex-setup.js");
  for (const f of tex.FONTS) assert.ok(fs.statSync(path.join(BRIDGE_DIR, "fonts", f)).size > 10000, f);
  for (const f of ["OFL-Carlito.txt", "OFL-Caladea.txt"]) {
    assert.match(fs.readFileSync(path.join(BRIDGE_DIR, "fonts", f), "utf8"), /SIL Open Font License/i);
  }
});
