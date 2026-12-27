// The LaTeX side of the résumé jobs (docs/APP-JOBS.md): which sources this hub
// will build, the build itself, and keeping a tectonic package cache warm.
// app-jobs.js holds the job types; tex-setup.js installs the engine at deploy.
// Zero npm dependencies, like the bridge.
//
// THE ENGINE'S UNTRUSTED MODE DOES NOT CONFINE READS. Measured 2026-12-27 on
// tectonic 0.17.0: with --untrusted, \openin, \input, \filedump and a
// pdf:fstream special all read absolute and ../ paths outside the build folder
// (it only turns shell escape and extra search paths off). On a dyno that
// includes /proc/<hub>/environ, which holds the hub's tokens, so a scrubbed
// child environment is not enough. A name blocklist was bypassed the same day,
// so builds are off unless the operator turns them on, and then:
//   1. approveSource() builds only a preamble the operator approved, byte for
//      byte, with a body whose every command is on the operator's list.
//   2. fileAccess() still refuses a source that names a way to read a file or
//      to build a command name.
//   3. buildPdf() discards a build whose engine reports a read outside its
//      folder. That report is complete for a build that succeeds only.
// None of the three is a sandbox.

"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn, spawnSync } = require("node:child_process");

// ── Reading TeX source ───────────────────────────────────────────────────────
// Every control sequence, as TeX's default catcodes read it, except that @ is
// counted as a letter (it is one after \makeatletter). `comment` marks those
// after a %, which the callers do NOT skip: inside \href and \url a % is an
// ordinary character and what follows it on the line still runs.
const LETTER = /[A-Za-z@]/;
function scanTex(src) {
  const uses = [];
  let comment = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\n" || c === "\r") comment = false;
    else if (c === "%") comment = true;
    else if (c === "\\") {
      let j = i + 1;
      while (j < src.length && LETTER.test(src[j])) j++;
      if (j === i + 1) j++;   // a control symbol: \% \\ \& and so on
      const name = src.slice(i, j).replace(/[\r\n]$/, " ");
      uses.push({ name, at: i, comment });
      if (/[\r\n]/.test(src[j - 1] || "")) comment = false;
      i = j - 1;
    }
  }
  return uses;
}

// The next position that is neither white space nor inside a comment.
function skip(src, i) {
  for (;;) {
    if (/\s/.test(src[i] || "")) i++;
    else if (src[i] === "%") { while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++; }
    else return i;
  }
}

// The environment a \begin or \end at `at` names: { env, end } for a literal
// name, { bad: true } for one that is computed, null when no name follows.
function envAt(src, at, name) {
  const i = skip(src, at + name.length);
  if (src[i] === "\\") return { bad: true };
  if (src[i] !== "{") return null;
  const close = src.indexOf("}", i);
  const env = close < 0 ? "" : src.slice(i + 1, close);
  return /^[A-Za-z@]+\*?$/.test(env) ? { env, end: close + 1 } : { bad: true };
}

// A BLACKLIST, NOT A SANDBOX: TeX is a programming language and the engine
// does not confine it, so this covers the routes known to this file, no more.
// Commands that read or write files, change how characters are read, or make a
// command name out of text. A one-page résumé needs none of them.
const FORBIDDEN = new Set(("openin read readline openout write immediate catcode csname endcsname ifcsname scantokens special " +
  "filedump filesize filemoddate mdfivesum verbatiminput XeTeXpicfile XeTeXpdffile ExplSyntaxOn ProvidesExplPackage " +
  "ProvidesExplClass ProvidesExplFile UseName ExpandArgs csuse cslet letcs csletcs csexpandonce addtocontents").split(" ")
  .map((n) => "\\" + n));
// The same, under internal names: \@input, \@@input, \@nameuse, \pdf@filedump, ...
const AT_FORBIDDEN = /input|include|openin|openout|write|read|@name|csname|scantokens|catcode|special|filedump|filesize|filemod|mdfive|onefilewith|fileswith/i;
// NO INPUT COMMAND AT ALL, not even with a literal file name: another macro can
// take the \input token and give it a path of its own (\def\y#1{\let\z#1}
// \y\input{a}\z{../x}; read a file with the real engine, 2026-12-27). A résumé
// is one file, so the only use is \input{glyphtounicode}, for pdfTeX; this
// engine is XeTeX, and buildPdf blanks it in its copy, leaving no token.
const INPUTS = new Set(["\\input", "\\include", "\\InputIfFileExists"]);
const GLYPHS = "\\\\input\\s*\\{\\s*glyphtounicode\\s*\\}";
const GLYPHS_HERE = new RegExp(GLYPHS, "y");
const GLYPHS_ALL = new RegExp(GLYPHS, "g");
const PACKAGES = new Set(["\\usepackage", "\\RequirePackage", "\\documentclass", "\\LoadClass"]);
const NAME = "[A-Za-z0-9_-]+(\\.(tex|sty|cls|def|cfg))?";
const NAME_LIST = new RegExp("^\\s*" + NAME + "(\\s*,\\s*" + NAME + ")*\\s*(?:,\\s*)?$");
const forbidden = (c) => FORBIDDEN.has(c) || (c.includes("@") && AT_FORBIDDEN.test(c));

function literalArg(src, from, pattern) {
  let i = skip(src, from);
  if (src[i] === "[") {
    let depth = 0;
    while (i < src.length && !(src[i] === "]" && depth === 0)) { if (src[i] === "{") depth++; if (src[i] === "}") depth--; i++; }
    i = skip(src, i + 1);
  }
  if (src[i] !== "{") return false;
  const close = src.indexOf("}", i);
  return close > i && pattern.test(src.slice(i + 1, close).replace(/%.*$/gm, ""));
}

// Without \makeatletter TeX reads "\input@x" as \input followed by "@x", so a
// name holding an @ is judged both ways.
const readings = (name) => (name.indexOf("@") > 1 ? [name, name.slice(0, name.indexOf("@"))] : [name]);

// What in this source could read a file or build a command name; [] when
// nothing. Comments are read too, for the reason at scanTex.
function fileAccess(src) {
  const found = new Set();
  if (src.includes("^^")) found.add("^^");   // TeX's other spelling of any character, a backslash included
  for (const { name, at } of scanTex(src)) {
    for (const c of readings(name)) {
      if (forbidden(c)) found.add(c);
      GLYPHS_HERE.lastIndex = at;
      if (INPUTS.has(c) && !GLYPHS_HERE.test(src)) found.add(c);
      // \usepackage takes a braced name; without one this is prose in a comment.
      if (PACKAGES.has(c) && /[{[\\]/.test(src[skip(src, at + c.length)] || "") && !literalArg(src, at + c.length, NAME_LIST)) found.add(c);
      if (c !== "\\begin" && c !== "\\end") continue;
      // \begin{x} runs \x, so the environment's name is judged as a command.
      // A \begin with no name in sight is one a macro will finish: \b{input}{x}.
      const e = envAt(src, at, c);
      if (!e && c === "\\end") continue;
      if (!e || e.bad) { found.add(c); continue; }
      const runs = readings("\\" + e.env.replace(/\*$/, ""));
      if (e.env.startsWith("filecontents") || runs.some((r) => forbidden(r) || INPUTS.has(r) || PACKAGES.has(r))) {
        found.add("\\begin{" + e.env + "}");
      }
    }
  }
  return [...found];
}

// The command names and environments a document uses.
function usage(src) {
  const live = new Set(), commented = new Set(), envs = new Set();
  for (const { name, at, comment } of scanTex(src)) {
    (comment ? commented : live).add(name);
    if (name === "\\begin" || name === "\\end") {
      const e = envAt(src, at, name);
      if (e && e.env) envs.add(e.env);
    } else if (/^\\(newenvironment|renewenvironment|newlist)$/.test(name)) {
      const m = /^\*?\s*\{([A-Za-z@]+\*?)\}/.exec(src.slice(at + name.length));
      if (m) envs.add(m[1]);
    }
  }
  return { live, commented, envs };
}

// Escapes that only print a character. A rewrite may need one the old document
// does not have ("30\%": a bare % would silently cut the line off).
const PRINTS = new Set(["\\%", "\\&", "\\$", "\\#", "\\_", "\\{", "\\}", "\\ ", "\\,", "\\\\"]);

// The control sequences and environments `body` uses that `oldSrc` does not,
// at most 5. One the old document has only in a comment may stay in a comment.
function newControl(oldSrc, body) {
  const old = usage(oldSrc);
  const found = new Set();
  if (body.includes("^^")) found.add("^^");
  for (const { name, at, comment } of scanTex(body)) {
    if (!PRINTS.has(name) && !old.live.has(name) && !(comment && old.commented.has(name))) found.add(name);
    if (name !== "\\begin" && name !== "\\end") continue;
    const e = envAt(body, at, name);
    if (e && e.env && !old.envs.has(e.env)) found.add("\\begin{" + e.env + "}");
    if (e && e.bad) found.add(name + "{...}");
  }
  return [...found].slice(0, 5);
}

// Everything up to and including the first \begin{document} that is not in a
// comment, and the rest; null when there is none.
function splitDocument(src) {
  for (const { name, at, comment } of scanTex(src)) {
    if (name !== "\\begin" || comment) continue;
    const e = envAt(src, at, name);
    if (e && e.env === "document") return { preamble: src.slice(0, e.end), body: src.slice(e.end), at };
  }
  return null;
}

// ── Links and addresses ──────────────────────────────────────────────────────
// A rewrite is read by a model that also reads a stranger's job listing, and the
// PDF is sent to employers: a link pointed elsewhere would be missed by eye. So
// a rewrite may name only the links and addresses its sources already name.
// A check of the text, not of what TeX will print.
//
// The endings that make a bare name an address; "Node.js" and "B.Tech" are not.
const TLDS = "com|net|org|io|dev|app|co|me|ai|xyz|info|biz|in|uk|us|de|eu|ly|gg|sh|to|link|site|online|top|click|page|example";
const HOST = "^(?:[\\p{L}\\p{N}-]+\\.)+";
const BARE_HOST = new RegExp(HOST + "(?:" + TLDS + ")(?=$|[/?#])", "u");
const WITH_PATH = new RegExp(HOST + "(?!(?:js|ts)[/?#])\\p{L}{2,}[/?#]", "u");
const URL_CHARS = 2048;
const EDGE = "*.,:;!?/-";

// Trimmed by hand: a regular expression for a long tail takes quadratic time.
function trimEdges(s) {
  let from = 0, to = s.length;
  while (from < to && EDGE.includes(s[from])) from++;
  while (to > from && EDGE.includes(s[to - 1])) to--;
  return s.slice(from, to);
}
const canonical = (address) => trimEdges(address.toLowerCase().replace(/^(?:https?:\/\/|mailto:)/, "").replace(/^www\./, ""));
const unescapeTex = (s) => s.replace(/\\[-\/]|\{\}/g, "").replace(/\\([%#_&$~])/g, "$1");

// Marks a target or option not closed within URL_CHARS: what TeX reads may
// differ from the part read here.
const CUT = "\u2026";

// Past the ] that ends an option at `at`: the first one outside braces, where an
// escaped brace or one in a comment opens no group. -1 when it is not found.
function afterOption(src, at) {
  const limit = Math.min(src.length, at + URL_CHARS);
  let depth = 0;
  for (let i = at + 1; i < limit; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "%") { while (i + 1 < limit && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++; }
    else if (src[i] === "{") depth++;
    else if (src[i] === "}") depth--;
    else if (src[i] === "]" && depth === 0) return i + 1;
  }
  return -1;
}

// What \href, \url and \nolinkurl point at. Only \href takes an option.
function linkTargets(src) {
  const found = [];
  for (const { name, at } of scanTex(src)) {
    if (name !== "\\href" && name !== "\\url" && name !== "\\nolinkurl") continue;
    let i = skip(src, at + name.length);
    if (name === "\\href" && src[i] === "[") {
      const after = afterOption(src, i);
      if (after < 0) { found.push("\\href[" + CUT); continue; }
      i = skip(src, after);
    }
    const open = src[i];
    if (!open) continue;
    const limit = Math.min(src.length, i + 1 + URL_CHARS);
    let end = i + 1;
    if (open === "{") {
      for (let depth = 0; end < limit && !(src[end] === "}" && depth === 0); end++) {
        if (src[end] === "{") depth++;
        else if (src[end] === "}") depth--;
      }
    } else {
      while (end < limit && src[end] !== open) end++;
    }
    found.push(unescapeTex(src.slice(i + 1, end)).trim() + (end < limit ? "" : CUT));
  }
  return found;
}

// The addresses written in a text, as a reader would see them.
function writtenAddresses(text) {
  const found = [];
  for (const word of unescapeTex(text).split(/[\s{}\\"'<>|()\[\],;$^~`]+/)) {
    const token = trimEdges(word);
    const scheme = token.indexOf("://");
    if (scheme >= 0) {
      let from = scheme;
      while (from && /[a-z0-9+.-]/i.test(token[from - 1])) from--;
      found.push(token.slice(from));
      continue;
    }
    for (const part of token.split(":")) {
      const lower = trimEdges(part).toLowerCase();
      const at = lower.indexOf("@");
      if ((at >= 0 && lower.indexOf(".", at) > at + 1) || lower.startsWith("www.") || BARE_HOST.test(lower) ||
        WITH_PATH.test(lower)) found.push(part);
    }
  }
  return found;
}

const addressesIn = (text) => [...new Set([...linkTargets(text), ...writtenAddresses(text)].map(canonical).filter(Boolean))];

// A link the source does not already have must also be a web or mail link:
// run:, javascript:, file: or a bare path does something else in a PDF viewer.
const NEW_SCHEME = /^(?:https|mailto):/i;

// The links and addresses of `body` that `known` does not have, at most 3.
function newAddresses(known, body) {
  const have = new Set(addressesIn(known));
  const kept = new Set(linkTargets(known));
  const links = linkTargets(body)
    .filter((t) => t && (t.endsWith(CUT) || (!kept.has(t) && !(NEW_SCHEME.test(t) && have.has(canonical(t))))))
    .map((t) => (canonical(t) && !have.has(canonical(t)) ? canonical(t) : t));
  const written = writtenAddresses(body).map(canonical).filter((a) => a && !have.has(a));
  return [...new Set([...links, ...written])].slice(0, 3);
}

// ── What an operator approved ────────────────────────────────────────────────
// A POSITIVE LIST, because TeX has too many ways to say "read a file" to name
// them: the preamble must be one the operator approved (its SHA-256) and the
// body may use only the command names the operator listed.
//
// Words no hub builds in a body, listed or not: they read or write files, define
// or rename commands, change how characters are read, load code by name, or
// make a command name out of text.
const NEVER = new Set([...[...FORBIDDEN, ...INPUTS, ...PACKAGES].map((n) => n.slice(1)),
  ...("input include openin openout read write immediate csname expandafter catcode def edef gdef xdef let futurelet " +
    "makeatletter usepackage RequirePackage documentclass special pdfextension directlua XeTeXdefaultencoding " +
    "XeTeXinputencoding lstinputlisting VerbatimInput verbatiminput filecontents newcommand renewcommand providecommand " +
    "DeclareRobustCommand newenvironment font fontspec setmainfont includegraphics " +
    "RequirePackageWithOptions LoadClassWithOptions IfFileExists renewenvironment NewDocumentCommand RenewDocumentCommand " +
    "ProvideDocumentCommand DeclareDocumentCommand NewDocumentEnvironment RenewDocumentEnvironment NewCommandCopy " +
    "RenewCommandCopy DeclareCommandCopy inputminted includepdf import subimport subfile CatchFileDef bibliography " +
    "usefont fontencoding fontfamily pagenumbering usetikzlibrary usetheme").split(" ")]);
// The control symbols a body may use: they print a character or a space.
const SYMBOLS = new Set(["\\", "&", "%", "$", "#", "_", "{", "}", ",", ";", "!", "/", "-", " ", "\t", "\n"]);
// XeTeX reads every Unicode letter as part of a name (and @ after
// \makeatletter), so a name is taken that widely and then must be plain ASCII.
const WORD = /[A-Za-z@\p{L}\p{M}]+/uy;
const ENV_NAME = /[ \t]*\n?[ \t]*\{([A-Za-z]+)\*?\}/y;
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/;

// Line endings as \n, no blanks at the end of a line. Not a regular expression
// for the blanks: a long run of them would take quadratic time.
function normalise(src) {
  return src.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    let end = line.length;
    while (end && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
    return line.slice(0, end);
  }).join("\n");
}

// The command names a body uses, and what in it no list could allow. Comments
// are read too, for the reason at scanTex.
function scanBody(body) {
  const commands = new Set(), problems = new Map();
  const refuse = (rule, command) => {
    const name = command === undefined ? {} : { command: command.slice(0, 40) };
    problems.set(rule + " " + name.command, { rule, ...name });
  };
  const use = (name) => {
    if (!/^[A-Za-z]+$/.test(name) || NEVER.has(name)) refuse("never-allowed", name);
    else commands.add(name);
  };
  for (let i = body.indexOf("\\"); i >= 0; i = body.indexOf("\\", i)) {
    WORD.lastIndex = i + 1;
    const word = WORD.exec(body);
    if (!word) {
      const symbol = i + 1 < body.length ? String.fromCodePoint(body.codePointAt(i + 1)) : "\n";
      if (!SYMBOLS.has(symbol)) refuse("symbol", symbol);
      // "\\x" is a line break and then x, unless something before it took the
      // first backslash as an ordinary character (a \verb or \url delimiter):
      // then it is \x. Refused, so no command hides behind a pair.
      WORD.lastIndex = i + 2;
      if (symbol === "\\" && WORD.test(body)) refuse("line-break");
      i += 1 + symbol.length;
      continue;
    }
    const name = word[0];
    i += 1 + name.length;
    use(name);
    if (name !== "begin" && name !== "end") continue;
    // \begin{x} runs \x, and \begin{begin} would take the next group as a name.
    ENV_NAME.lastIndex = i;
    const env = ENV_NAME.exec(body);
    if (!env || env[1] === "begin" || env[1] === "end") refuse("environment", name);
    else use(env[1]);
  }
  return { commands: [...commands], problems: [...problems.values()] };
}

// A source as it would be built, the digest of its preamble (everything before
// \begin{document}), the commands of its body and what no list could allow.
function inspectSource(source) {
  const text = normalise(source);
  const problems = [];
  if (text.includes("^^")) problems.push({ rule: "caret" });
  if (CONTROL_CHARS.test(text)) problems.push({ rule: "control-character" });
  const split = splitDocument(text);
  if (!split) return { text, digest: null, commands: [], problems: [...problems, { rule: "document" }] };
  const digest = crypto.createHash("sha256").update(normalise(text.slice(0, split.at))).digest("hex");
  const body = scanBody(text.slice(split.at));
  return { text, digest, commands: body.commands, problems: [...problems, ...body.problems] };
}

// The two settings as the operator wrote them; anything malformed is left out.
function parseApproval(preambles, commands) {
  const list = (raw, pattern) => new Set(String(raw || "").split(",").map((s) => s.trim()).filter((s) => pattern.test(s)));
  return { preambles: new Set([...list(preambles, /^[0-9a-f]{64}$/i)].map((s) => s.toLowerCase())),
    commands: list(commands, /^[A-Za-z]+$/) };
}

// { source } to build, or the first rule that refuses it: { rule, command? }.
function approveSource(source, { preambles, commands }) {
  const seen = inspectSource(source);
  if (seen.digest && !preambles.has(seen.digest)) return { rule: "preamble" };
  if (seen.problems.length) return seen.problems[0];
  const unlisted = seen.commands.find((name) => !commands.has(name));
  return unlisted === undefined ? { source: seen.text } : { rule: "command", command: unlisted.slice(0, 40) };
}

// ── Reading the PDF ──────────────────────────────────────────────────────────
// Pages from the page objects (xdvipdfmx packs them into compressed object
// streams), and whether a ToUnicode map reads a glyph back as U+2010.
// NO HYPHEN REWRITE IS NEEDED with these fonts: measured 2026-12-27, all eight
// styles of Carlito and Caladea under tectonic 0.17.0 extract "-" as ASCII
// (pdftotext: 32 hyphens, no U+2010, in the test résumé). The check stays so a
// different font or engine says so instead of passing silently.
const MAX_INFLATE = 32 * 1024 * 1024;
function pdfFacts(buf) {
  const raw = buf.toString("latin1");
  const opens = /(?<!end)stream\r?\n/g;
  let plain = "", packed = "", u2010 = false, at = 0, m;
  while ((m = opens.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    const dict = raw.slice(raw.lastIndexOf(" obj", m.index), m.index);
    plain += raw.slice(at, m.index);
    at = opens.lastIndex = end + "endstream".length;
    let data = buf.subarray(start, end);
    if (dict.includes("/FlateDecode")) {
      try { data = zlib.inflateSync(data, { maxOutputLength: MAX_INFLATE }); } catch { continue; }
    }
    const text = data.toString("latin1");
    if (dict.includes("/ObjStm")) packed += text;
    if (text.includes("beginbf") && /<[0-9a-f]{4}>\s*<2010>/i.test(text)) u2010 = true;
  }
  plain += raw.slice(at);
  return { pages: ((plain + packed).match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length, u2010 };
}

// ── Building ─────────────────────────────────────────────────────────────────
const FONTS = ["Carlito", "Caladea"].flatMap((f) => ["Regular", "Bold", "Italic", "BoldItalic"].map((s) => f + "-" + s + ".ttf"));
// maxFileBlocks is ulimit -f's unit (512 bytes in sh): no file the engine
// writes, its cache included, grows past 64 MB.
// CPU: a build of the one-page fixture took 0.8 s of CPU, and 1.8 s when it
// also had to make the LaTeX format (tectonic 0.17.0 on a Mac, 2026-12-27), so
// 60 s stops a runaway and nothing else. Memory: resident size peaked at 275 MB
// in those runs; maxMemoryKb (ulimit -v, address space) is 1 GB. It could NOT
// be measured: macOS refuses the limit. It is set only on builds from the cache
// (a download may start many threads), and the warm-up's last step is such a
// build, so a hub where 1 GB is too little reports "failed" and offers nothing.
const BUILD = { timeoutMs: 120 * 1000, maxPdfBytes: 5 * 1024 * 1024, maxFileBlocks: 131072, maxCpuSeconds: 60,
  maxMemoryKb: 1024 * 1024, logLines: 40, logChars: 2000, tailBytes: 64 * 1024 };
// A system font loaded by name is read by absolute path (measured with macOS
// fonts); a font file cannot bring text back out.
const FONT_FILE = /\.(ttf|otf|ttc|otc|dfont|pfb)$/i;
const ABSOLUTE_READ = /accessing absolute path `([^`]*)`/g;

// The engine at `bin`, or the one tex-setup.js put in dir/vendor. PATH is never
// searched: a tectonic that happens to be installed must not start downloads.
function findEngine({ bin, dir, env = process.env }) {
  const file = bin || path.join(dir, "vendor", "tectonic");
  const fonts = path.join(dir, "fonts");
  if (!FONTS.every((f) => fs.existsSync(path.join(fonts, f)))) return null;
  const v = spawnSync(file, ["--version"], { encoding: "utf8", timeout: 10000, env: { PATH: env.PATH || process.env.PATH } });
  if (v.status !== 0) return null;
  const version = ((/tectonic\s+(\S+)/i.exec(v.stdout) || [])[1] || "unknown").slice(0, 40);
  return { bin: file, version: "tectonic " + version, fonts, cacheDir: null, onlyCached: false };
}

// The engine gets what it needs and nothing else the hub holds.
function buildEnv(engine, base, dir) {
  const env = {
    PATH: base.PATH || process.env.PATH || "/usr/bin:/bin",
    // Without a cache directory tectonic derives one from HOME, so it keeps the real one.
    HOME: engine.cacheDir ? dir : base.HOME || os.homedir(),
    TMPDIR: dir,
    TECTONIC_UNTRUSTED_MODE: "1",
    FONTCONFIG_FILE: path.join(dir, "fonts.conf"),
  };
  if (engine.cacheDir) env.TECTONIC_CACHE_DIR = engine.cacheDir;
  for (const k of ["SSL_CERT_FILE", "SSL_CERT_DIR"]) if (base[k]) env[k] = base[k];
  return env;
}

function runEngine(engine, args, { dir, env, timeoutMs, onChild, cpuSeconds = BUILD.maxCpuSeconds }) {
  return new Promise((resolve) => {
    const outside = new Set();
    let tail = "", held = "", timedOut = false, child;
    try {
      // sh only to set the limits; exec leaves the engine in this process.
      const limits = [["-f", BUILD.maxFileBlocks], ["-t", cpuSeconds],
        ...(engine.onlyCached ? [["-v", BUILD.maxMemoryKb]] : [])]
        .map(([flag, n]) => "ulimit " + flag + " " + Number(n) + " 2>/dev/null; ").join("");
      child = spawn("/bin/sh", ["-c", limits + "exec \"$0\" \"$@\"", engine.bin, ...args],
        { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ spawnError: e.code || "spawn failed" });
    }
    onChild(child);
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, Math.max(1, timeoutMs));
    // Scanned as it arrives, not from the tail: later output cannot push a warning out.
    const take = (chunk) => {
      const text = held + chunk;
      for (const m of text.matchAll(ABSOLUTE_READ)) if (!FONT_FILE.test(m[1])) outside.add(m[1]);
      held = text.slice(text.lastIndexOf("\n") + 1).slice(-4096);
      tail = (tail + chunk).slice(-BUILD.tailBytes);
    };
    child.stdout.setEncoding("utf8").on("data", take);
    child.stderr.setEncoding("utf8").on("data", take);
    child.on("error", (e) => { clearTimeout(timer); onChild(null); resolve({ spawnError: e.code || "spawn failed" }); });
    child.on("close", (code) => { clearTimeout(timer); onChild(null); resolve({ code, timedOut, outside, tail }); });
  });
}

// The files the engine says it read, from its makefile rules, that are neither
// in the build folder nor a font; null when it wrote no rules.
function readOutside(dir) {
  let rules;
  try { rules = fs.readFileSync(path.join(dir, "deps.mk"), "utf8"); } catch { return null; }
  return rules.slice(rules.indexOf(" : ") + 3).split(/ \\\r?\n +/).map((f) => f.replace(/\r?\n$/, "")).filter((f) =>
    f && !path.resolve(dir, f).startsWith(dir + path.sep) && !FONT_FILE.test(f));
}

function logTail(dir, output) {
  let text;
  try { text = fs.readFileSync(path.join(dir, "resume.log")).subarray(-BUILD.tailBytes).toString("utf8"); } catch { text = output; }
  return text.split(dir).join(".").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").split("\n").filter((l) => l.trim())
    .slice(-BUILD.logLines).join("\n").slice(-BUILD.logChars);
}

// The line of the source TeX stopped on, or null. tectonic names the file
// ("error: resume.tex:43:", 0.17.0, 2026-12-27); the log's "l.43" is used only
// when it names none, and only a number that is a line of the source is taken.
// This number is all a client learns from a log.
function errorLine(output, log, source) {
  const named = /^error: (.+?):(\d+):/m.exec(output);
  const at = named ? (named[1] === "resume.tex" ? named[2] : null) : (/^l\.(\d+) /m.exec(log) || [])[1];
  const n = Number(at);
  return n >= 1 && n <= source.split("\n").length ? n : null;
}

// One build in its own empty folder, removed afterwards. Answers
//   { ok: true, pdf, pages, warnings }
//   { ok: false, kind: "compile" | "unsafe" | "missing", log, line }
// log is for the hub's own log, never for a client.
// onDir and onChild hand the caller what it must remove or kill if it stops early.
async function buildPdf(engine, source, { tmpRoot = os.tmpdir(), timeoutMs = BUILD.timeoutMs, env = process.env,
  cpuSeconds, onChild = () => {}, onDir = () => {} } = {}) {
  // The real path: the engine's file list is compared against it (macOS /var is a link).
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, "claude-app-build-")));
  onDir(dir);
  const fail = (kind, log, line = null) => ({ ok: false, kind, log, line });
  try {
    fs.mkdirSync(path.join(dir, "fonts"));
    for (const f of FONTS) fs.copyFileSync(path.join(engine.fonts, f), path.join(dir, "fonts", f));
    fs.writeFileSync(path.join(dir, "resume.tex"), source.replace(GLYPHS_ALL, "\\relax{}"));
    // Linux tectonic looks fonts up through fontconfig; without a file of its
    // own it would read the host's, or complain that there is none.
    fs.writeFileSync(path.join(dir, "fonts.conf"),
      "<?xml version=\"1.0\"?>\n<fontconfig><dir>" + path.join(dir, "fonts") + "</dir><cachedir>" + path.join(dir, "fc") +
      "</cachedir></fontconfig>\n");
    const args = ["--untrusted", "--color", "never", "--keep-logs", "--makefile-rules", "deps.mk",
      ...(engine.onlyCached ? ["--only-cached"] : []), "resume.tex"];
    const r = await runEngine(engine, args, { dir, env: buildEnv(engine, env, dir), timeoutMs, onChild, cpuSeconds });
    if (r.spawnError) return fail("missing", "could not start tectonic (" + r.spawnError + ")");
    if (r.outside.size) return fail("unsafe", "");
    if (r.timedOut) return fail("compile", "the build took longer than " + timeoutMs / 1000 + " s and was stopped");
    let size = 0;
    try { size = fs.statSync(path.join(dir, "resume.pdf")).size; } catch {}
    if (size > BUILD.maxPdfBytes) return fail("compile", "the PDF is larger than " + BUILD.maxPdfBytes / 1048576 + " MB");
    if (r.code !== 0 || !size) {
      const log = logTail(dir, r.tail);
      return fail("compile", log, errorLine(r.tail, log, source));
    }
    const outside = readOutside(dir);
    if (outside === null) return fail("compile", "the engine wrote no list of the files it read, so the PDF was discarded");
    if (outside.length) return fail("unsafe", "");
    const pdf = fs.readFileSync(path.join(dir, "resume.pdf"));
    const facts = pdfFacts(pdf);
    if (!facts.pages) return fail("compile", "the PDF has no pages");
    return { ok: true, pdf, pages: facts.pages, warnings: facts.u2010 ? ["Hyphens in the PDF text were not normalised."] : [] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── The package cache ────────────────────────────────────────────────────────
// THE CACHE IS NOT IN THE SLUG BY DEFAULT, to keep the slug as it was: the
// deployed one was 530 MB on 2026-12-27, and Heroku documents a default limit
// of 1000 MB after compression (devcenter, slug-compiler, read the same day).
// The hub fills one in
// temporary storage when it starts, by building tex-warm.tex, and offers the
// build job types only once that has worked. A hub with room can ship it
// (tex-setup.js, BRIDGE_APP_TEX_CACHE_IN_SLUG=1). A cold fill took 325 s on a
// Mac (2026-12-27), more than one attempt's limit, and the bundle server
// answers 429 to bursts (seen the same day), hence the retries. tectonic
// renames each download into place (0.17.0 cache.rs), so a killed attempt
// leaves no half file and the next one carries on where it stopped.
const WARM = { attempts: 3, timeoutMs: 5 * 60 * 1000, retryMs: 10 * 1000, cooldownMs: 5 * 60 * 1000 };

// Builds the sample with downloads allowed (unless `shipped` says the cache is
// there already), then from the cache alone, which is how every job builds.
async function warmCache(engine, sample, { shipped = false, retryMs = WARM.retryMs, wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  cancelled = () => false, ...build } = {}) {
  const opts = { timeoutMs: WARM.timeoutMs, ...build };
  let got = null;
  for (let attempt = 1; !shipped && attempt <= WARM.attempts && !cancelled(); attempt++) {
    got = await buildPdf({ ...engine, onlyCached: false }, sample, opts);
    if (got.ok) break;
    if (attempt < WARM.attempts) await wait(retryMs * attempt);
  }
  if (cancelled()) throw new Error("stopped");
  if (!got || got.ok) got = await buildPdf({ ...engine, onlyCached: true }, sample, opts);
  // The log rides beside the message: the message reaches clients, the log must not.
  if (!got.ok) throw Object.assign(new Error("the sample did not build"), { log: got.log || got.kind });
}

// The temporary cache has a name anyone on the host can guess, and what is in it
// is code the engine runs: a folder another user made first, or a link put in its
// place, is refused. The bundle itself cannot be pinned: tectonic 0.17.0 takes
// --bundle URL but no expected digest (its help and source, 2026-12-27).
function ownFolder(folder) {
  const s = fs.lstatSync(folder);
  if (!s.isDirectory() || (process.getuid && s.uid !== process.getuid())) {
    throw new Error("the cache folder is not a folder of this user's own");
  }
}

// The hub's engine and its cache. state(): "absent" (no engine), "warming",
// "ready" or "failed". After a failure ensure() starts again once cooldownMs
// has passed; the hub calls it when asked for its health or given a build job.
function createToolchain({ bin, dir, env = process.env, tmpRoot = os.tmpdir(), log = () => {}, onSettled = () => {},
  retryMs = WARM.retryMs, cooldownMs = WARM.cooldownMs } = {}) {
  const engine = bin === false ? null : findEngine({ bin, dir, env });
  let state = engine ? "warming" : "absent";
  let settled = Promise.resolve(state);
  let error = null, failedAt = 0, child = null, folder = null, timer = null, closed = false;
  const inSlug = path.join(dir, "vendor", "tex-cache");
  const shipped = !!engine && fs.existsSync(path.join(inSlug, ".warm"));
  if (engine) {
    engine.cacheDir = shipped ? inSlug : env.TECTONIC_CACHE_DIR ||
      path.join(tmpRoot, "claude-app-tex-cache" + (process.getuid ? "-" + process.getuid() : ""));
  }

  async function warm() {
    const started = Date.now();
    try {
      fs.mkdirSync(engine.cacheDir, { recursive: true, mode: 0o700 });
      if (!shipped) ownFolder(engine.cacheDir);
      await warmCache(engine, fs.readFileSync(path.join(dir, "tex-warm.tex"), "utf8"), {
        shipped, retryMs, env, tmpRoot, cancelled: () => closed, onChild: (c) => { child = c; }, onDir: (d) => { folder = d; },
        wait: (ms) => new Promise((r) => { timer = setTimeout(r, ms); }),
      });
      engine.onlyCached = true;
      state = "ready";
      error = null;
      log("tex: sample built in " + ((Date.now() - started) / 1000).toFixed(1) + " s (" + engine.version + ", cache " +
        (shipped ? "from the slug" : "in temporary storage") + "); resume-update and resume-compile are on");
    } catch (e) {
      state = "failed";
      failedAt = Date.now();
      error = e.message;
      if (!closed) {
        log("tex: " + e.message + "; resume-update and resume-compile are off until a retry works" +
          (e.log ? " tex-log " + JSON.stringify(e.log) : ""));
      }
    }
    if (!closed) onSettled(state);
    return state;
  }
  const start = () => {
    state = "warming";
    settled = warm();
  };
  if (engine) start();

  return {
    state: () => state,
    error: () => error,
    engine: () => engine,
    settled: () => settled,
    ensure() {
      if (state === "failed" && !closed && Date.now() - failedAt >= cooldownMs) start();
      return state;
    },
    close() {
      closed = true;
      clearTimeout(timer);
      if (child) child.kill("SIGKILL");
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
    },
  };
}

module.exports = { scanTex, fileAccess, newControl, newAddresses, splitDocument, inspectSource, approveSource, parseApproval, pdfFacts, findEngine, buildPdf, warmCache, createToolchain,
  FONTS, BUILD };
