import test from "node:test";
import assert from "node:assert/strict";
import { parseMarkdown, parseInline, renderMarkdown } from "../web/studio/markdown.js";

// A minimal document: enough to see which nodes renderMarkdown builds.
const node = (tag) => ({ tag, children: [], className: "", append(...c) { this.children.push(...c); } });
const doc = { createElement: node, createDocumentFragment: () => node("#frag"), createTextNode: (v) => ({ tag: "#text", v }) };
const html = (n) => n.tag === "#text" ? n.v : n.tag === "#frag" ? n.children.map(html).join("") : `<${n.tag}>${n.children.map(html).join("")}</${n.tag}>`;
const md = (s, partial = false) => html(renderMarkdown(s, { partial, doc }));

test("paragraphs, lists and inline marks", () => {
  const s = "Here is the plan.\nTwo lines.\n\n- **Guitar** lead\n- `compose_score_layer` call\n\n1. First\n2. Second\n\nDone.";
  assert.equal(md(s), "<p>Here is the plan.<br></br>Two lines.</p><ul><li><strong>Guitar</strong> lead</li><li><code>compose_score_layer</code> call</li></ul><ol><li>First</li><li>Second</li></ol><p>Done.</p>");
});

test("a line right after an item continues it; a heading is a bold line", () => {
  assert.equal(md("## Mix\n- one\n  wraps here\n- two"), "<p><strong>Mix</strong></p><ul><li>one wraps here</li><li>two</li></ul>");
});

test("markup in a reply stays text", () => {
  const out = renderMarkdown("<img src=x onerror=alert(1)> **<b>hi</b>**", { doc });
  const p = out.children[0];
  assert.equal(p.children[0].tag, "#text");
  assert.equal(p.children[0].v, "<img src=x onerror=alert(1)> ");
  assert.equal(p.children[1].tag, "strong");
  assert.equal(p.children[1].children[0].v, "<b>hi</b>");
});

test("while streaming, unclosed marks style the tail and bare markers wait", () => {
  assert.equal(md("Adding **Tsoi gui", true), "<p>Adding <strong>Tsoi gui</strong></p>");
  assert.equal(md("Call `compose_sc", true), "<p>Call <code>compose_sc</code></p>");
  assert.equal(md("Plan:\n-", true), "<p>Plan:</p>");
  assert.equal(md("Adding **", true), "<p>Adding </p>");
  // the finished text shows a stray marker as it is
  assert.equal(md("2 ** 3 and a ` tick"), "<p>2 ** 3 and a ` tick</p>");
});

test("parseInline nests code in bold", () => {
  assert.deepEqual(parseInline("**run `x`**"), [{ t: "b", v: [{ t: "text", v: "run " }, { t: "code", v: "x" }] }]);
  assert.equal(parseMarkdown("3. c\n4. d")[0].start, 3);
});
