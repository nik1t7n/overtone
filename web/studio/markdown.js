// Assistant replies as a small, safe subset of Markdown: paragraphs, "- " / "* " / "1. " lists, **bold**, `code`, and
// "#" headings shown as bold lines. Built from DOM nodes and text nodes only, never from HTML strings, so nothing
// in a reply can become markup. While a reply streams (partial), an unclosed ** or ` on the last line already styles
// what follows and a bare list marker waits for its text, so markers never flash on screen.

const ITEM_UL = /^\s*[-*•]\s+(.*)$/;
const ITEM_OL = /^\s*(\d{1,3})[.)]\s+(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;
const BARE_MARKER = /^\s*([-*•]|\d{1,3}[.)]?)\s*$/;

// Inline runs: [{ t: "text" | "code", v }] or { t: "b", v: runs }.
export function parseInline(s, partial = false) {
  const out = [];
  let buf = "", i = 0;
  const flush = () => { if (buf) { out.push({ t: "text", v: buf }); buf = ""; } };
  while (i < s.length) {
    if (s[i] === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i + 1 || (end < 0 && partial && i + 1 < s.length)) {
        flush(); out.push({ t: "code", v: s.slice(i + 1, end < 0 ? s.length : end) });
        i = end < 0 ? s.length : end + 1; continue;
      }
      if (end < 0 && partial) { i = s.length; continue; }
    } else if (s.startsWith("**", i)) {
      const end = s.indexOf("**", i + 2);
      if (end > i + 2 || (end < 0 && partial && i + 2 < s.length)) {
        flush(); out.push({ t: "b", v: parseInline(s.slice(i + 2, end < 0 ? s.length : end), partial && end < 0) });
        i = end < 0 ? s.length : end + 2; continue;
      }
      if (end < 0 && partial) { i = s.length; continue; }
    }
    buf += s[i++];
  }
  flush();
  return out;
}

// Blocks: { type: "p", lines: [runs] } | { type: "ul" | "ol", start, items: [runs] } | { type: "h", runs }.
export function parseMarkdown(text, { partial = false } = {}) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  if (partial && lines.length && BARE_MARKER.test(lines.at(-1))) lines.pop();
  const blocks = [];
  let cur = null, gap = true;
  lines.forEach((line, n) => {
    const last = partial && n === lines.length - 1;
    if (!line.trim()) { gap = true; return; }
    const ul = line.match(ITEM_UL), ol = ul ? null : line.match(ITEM_OL), h = ul || ol ? null : line.match(HEADING);
    if (ul || ol) {
      const type = ul ? "ul" : "ol";
      const runs = parseInline((ul ? ul[1] : ol[2]).trim(), last);
      if (cur?.type === type) cur.items.push(runs);
      else blocks.push(cur = { type, start: ol ? Number(ol[1]) : 1, items: [runs] });
    } else if (h) {
      blocks.push({ type: "h", runs: parseInline(h[1].replace(/\s*#+\s*$/, "").trim(), last) }); cur = null;
    } else if (!gap && (cur?.type === "ul" || cur?.type === "ol")) {
      cur.items[cur.items.length - 1].push({ t: "text", v: " " }, ...parseInline(line.trim(), last));
    } else if (!gap && cur?.type === "p") {
      cur.lines.push(parseInline(line.trim(), last));
    } else {
      blocks.push(cur = { type: "p", lines: [parseInline(line.trim(), last)] });
    }
    gap = false;
  });
  return blocks;
}

function appendRuns(doc, parent, runs) {
  for (const r of runs) {
    if (r.t === "text") parent.append(doc.createTextNode(r.v));
    else if (r.t === "code") { const c = doc.createElement("code"); c.append(doc.createTextNode(r.v)); parent.append(c); }
    else { const b = doc.createElement("strong"); appendRuns(doc, b, r.v); parent.append(b); }
  }
}

export function renderMarkdown(text, { partial = false, doc = globalThis.document } = {}) {
  const frag = doc.createDocumentFragment();
  for (const b of parseMarkdown(text, { partial })) {
    if (b.type === "p" || b.type === "h") {
      const p = doc.createElement("p");
      if (b.type === "h") { p.className = "as-h"; const s = doc.createElement("strong"); appendRuns(doc, s, b.runs); p.append(s); }
      else b.lines.forEach((runs, i) => { if (i) p.append(doc.createElement("br")); appendRuns(doc, p, runs); });
      frag.append(p);
    } else {
      const list = doc.createElement(b.type);
      if (b.type === "ol" && b.start !== 1) list.start = b.start;
      for (const runs of b.items) { const li = doc.createElement("li"); appendRuns(doc, li, runs); list.append(li); }
      frag.append(list);
    }
  }
  return frag;
}
