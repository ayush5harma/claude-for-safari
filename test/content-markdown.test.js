// The panel renders a reply with md() and assigns the result to innerHTML, so
// md() is the one place reply text becomes markup. A reply can quote a page
// the user is reading, which makes its text untrusted: nothing in it may end
// up as a tag or as an attribute of the tags md() writes itself.
//
// md() is taken out of the content script by its source text and run alone:
// it is a pure string function, and loading the whole script needs a DOM.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC = fs.readFileSync(path.join(__dirname, "..", "extension", "content.js"), "utf8");
const start = SRC.indexOf("function md(src) {");
const end = SRC.indexOf("\n}\n", start);
assert.ok(start > 0 && end > start, "md() not found in extension/content.js");
const md = vm.runInNewContext(`(${SRC.slice(start, end + 2)})`);

// Every tag md() may write, with the only attributes it may carry.
const ALLOWED = /^<(?:\/?(?:code|b|h4|pre|div|span|a)|br\/|div class="li"|span class="ln"|a href="[^"<>]*" target="_blank" rel="noopener noreferrer")>$/;
function tags(html) { return html.match(/<[^>]*>/g) || []; }

test("a quote in a link address cannot add an attribute", () => {
  const out = md('[x](https://example.com/"onmouseover="alert(1))');
  for (const tag of tags(out)) assert.match(tag, ALLOWED);
  assert.ok(!/\son\w+=/i.test(out.replace(/&quot;|&#39;/g, "")), out);
  assert.ok(out.includes("&quot;onmouseover=&quot;"), out);
});

test("a single quote in a link address stays inside the address", () => {
  const out = md("[x](https://example.com/'onclick='alert(1))");
  for (const tag of tags(out)) assert.match(tag, ALLOWED);
  assert.ok(out.includes("&#39;onclick=&#39;"), out);
});

test("quotes in plain text and in code are escaped, and nothing else changes", () => {
  assert.equal(md('say "hi" & \'bye\''), "say &quot;hi&quot; &amp; &#39;bye&#39;");
  assert.equal(md('```\na = "b"\n```'), "<pre>a = &quot;b&quot;</pre>");
  assert.equal(md('`x="y"`'), "<code>x=&quot;y&quot;</code>");
});

test("markup in a reply is text, and md's own marks still render", () => {
  assert.equal(md("<img src=x onerror=alert(1)>"), "&lt;img src=x onerror=alert(1)&gt;");
  assert.equal(md("**bold** and [a link](https://example.com/a?b=1&c=2)"),
    '<b>bold</b> and <a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">a link</a>');
  assert.equal(md("# Title\n- one\n1. two"),
    '<h4>Title</h4><br/><div class="li">one</div><br/><div class="li"><span class="ln">1.</span>two</div>');
});
