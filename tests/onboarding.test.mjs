// Mascot onboarding tour: step copy in both languages, mascot SVG for every mood, card placement,
// auto-start rule, wiring into the page, the app and the Producer prompt, and repo hygiene.
// node --test tests/onboarding.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  ONBOARDING_STEPS, MASCOT_MOODS, LS_DONE,
  renderMascotSvg, placeCard, gazeToward, shouldAutoStart, createOnboarding,
} from "../web/studio/onboarding.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const EM_DASH = String.fromCharCode(0x2014);
const TOUCHED = [
  "web/studio/onboarding.js", "web/studio/app.js", "web/index.html", "web/studio/app.css",
  "server/prompt.py", "tests/onboarding.test.mjs",
];

test("nine steps, each with a known mood and short plain-English copy", () => {
  assert.equal(ONBOARDING_STEPS.length, 9);
  assert.deepEqual(MASCOT_MOODS, ["wink", "rest", "vibe", "wow", "think", "done"]);
  const ids = new Set();
  for (const s of ONBOARDING_STEPS) {
    assert.ok(s.id && !ids.has(s.id), `unique id ${s.id}`);
    ids.add(s.id);
    assert.ok(MASCOT_MOODS.includes(s.mood), `${s.id} mood ${s.mood}`);
    assert.ok(s.center || (Array.isArray(s.targets) && s.targets.length), `${s.id} has a target or is centered`);
    assert.ok(s.title?.trim() && s.body?.trim(), `${s.id} has title and body`);
    const sentences = s.body.split(/[.!?](?:\s|$)/).filter((x) => x.trim()).length;
    assert.ok(sentences <= 2, `${s.id} is one or two sentences`);
    for (const k of ["title", "body", "tip", "next", "peek"]) {
      if (s[k] === undefined) continue;
      assert.ok(!s[k].includes(EM_DASH), `${s.id}.${k} has no em dash`);
      assert.doesNotMatch(s[k], /[\u0400-\u04FF]/, `${s.id}.${k} is English`);
    }
    assert.equal(s.en, undefined, "no per-language copy");
    assert.equal(s.ru, undefined, "no per-language copy");
  }
  assert.equal(ONBOARDING_STEPS[0].mood, "wink");
  assert.ok(ONBOARDING_STEPS[0].center && ONBOARDING_STEPS.at(-1).center);
  assert.equal(ONBOARDING_STEPS.at(-1).mood, "done");
  assert.equal(LS_DONE, "overtone.onboarding.done.v1");
});

test("the tour visits every v0.5 area", () => {
  const targets = ONBOARDING_STEPS.flatMap((s) => s.targets || []);
  for (const sel of ["#vv-stage", "#vv-tiles", "#vv-lab", ".vv-dec", "#as-panel", "#ver-btn", "#vb-export", "#mode-seg"]) {
    assert.ok(targets.includes(sel), `tour points at ${sel}`);
  }
});

test("renderMascotSvg draws a valid 52x52 squircle for every mood and gaze", () => {
  for (const mood of MASCOT_MOODS) {
    for (const gaze of [{}, { dx: 3, dy: -3 }, { dx: -9, dy: 9 }]) {
      const svg = renderMascotSvg(mood, gaze);
      assert.match(svg, /^<svg [^>]*viewBox="0 0 52 52"[^>]*>/);
      assert.ok(svg.endsWith("</svg>"));
      assert.match(svg, new RegExp(`data-mood="${mood}"`));
      assert.match(svg, /<rect class="ob-m-body" width="52" height="52" rx="13"/);
      assert.match(svg, /class="ob-m-wave"/);
      assert.equal((svg.match(/class="ob-e /g) || []).length, 2, `${mood} has two eyes`);
      const [, dx, dy] = svg.match(/translate\((-?[\d.]+)px,(-?[\d.]+)px\)/).map(Number);
      assert.ok(Math.abs(dx) <= 3 && Math.abs(dy) <= 3, "gaze is clamped to 3px");
      // Balanced tags: every opened element is closed or self-closed.
      const opens = (svg.match(/<(?!\/)[a-zA-Z]+[^>]*[^/]>/g) || []).length;
      const closes = (svg.match(/<\/[a-zA-Z]+>/g) || []).length;
      assert.equal(opens, closes, `${mood} tags balance`);
    }
  }
  assert.match(renderMascotSvg("done"), /q4\.9-7\.3 9\.8 0[\s\S]*q4\.9-7\.3 9\.8 0/, "done is two happy arcs");
  assert.match(renderMascotSvg("wow"), /<circle[\s\S]*<circle/, "wow is two round eyes");
  assert.match(renderMascotSvg("nope"), /data-mood="rest"/, "unknown mood falls back to rest");
});

test("placeCard keeps the card beside the spotlight and inside the viewport", () => {
  const view = { w: 1440, h: 900 }, card = { w: 352, h: 220 };
  const inside = (p) => p.x >= 12 && p.y >= 12 && p.x + card.w <= view.w - 12 && p.y + card.h <= view.h - 12;
  const narrowLeft = placeCard({ x: 300, y: 120, w: 120, h: 40 }, card, view);
  assert.equal(narrowLeft.side, "right"); assert.ok(inside(narrowLeft));
  const rightPanel = placeCard({ x: 1060, y: 0, w: 380, h: 900 }, card, view);
  assert.equal(rightPanel.side, "left"); assert.ok(inside(rightPanel));
  const wideTop = placeCard({ x: 260, y: 90, w: 800, h: 300 }, card, view);
  assert.equal(wideTop.side, "bottom"); assert.ok(inside(wideTop));
  const huge = placeCard({ x: 0, y: 0, w: 1440, h: 900 }, card, view);
  assert.ok(inside(huge), "no room anywhere still stays on screen");
  const center = placeCard(null, card, view);
  assert.equal(center.side, "center");
  assert.equal(center.x, (view.w - card.w) / 2);
  const phone = placeCard({ x: 10, y: 400, w: 370, h: 60 }, { w: 366, h: 240 }, { w: 390, h: 844 });
  assert.equal(phone.x, 12, "phone width keeps the 12px gutter");
  assert.ok(phone.y >= 12 && phone.y + 240 <= 844 - 12);
});

test("gaze leans toward the target within 3px", () => {
  assert.deepEqual(gazeToward({ x: 0, y: 0 }, { x: 0, y: 0 }), { dx: 0, dy: 0 });
  const right = gazeToward({ x: 0, y: 0 }, { x: 500, y: 0 });
  assert.equal(right.dx, 3); assert.equal(right.dy, 0);
  const upLeft = gazeToward({ x: 100, y: 100 }, { x: 0, y: 0 });
  assert.ok(upLeft.dx < 0 && upLeft.dy < 0 && Math.abs(upLeft.dx) <= 3 && Math.abs(upLeft.dy) <= 3);
});

test("the auto-start rule", () => {
  assert.equal(shouldAutoStart({}), true, "first visit");
  assert.equal(shouldAutoStart({ done: "1" }), false, "already seen");
  assert.equal(shouldAutoStart({ webdriver: true }), false, "automated browsers stay clean");
  assert.equal(shouldAutoStart({ search: "?notour=1" }), false);
  assert.equal(shouldAutoStart({ search: "?tour=1", done: "1", webdriver: true }), true, "?tour=1 forces it");
});

test("createOnboarding exposes the control surface without touching the DOM", () => {
  const tour = createOnboarding({});
  for (const k of ["start", "stop", "isOpen", "next", "back", "autoStart", "destroy"]) assert.equal(typeof tour[k], "function", k);
  assert.equal(tour.steps, ONBOARDING_STEPS);
  assert.equal(tour.isOpen(), false);
  assert.equal(tour.setLang, undefined, "English only, no language switch");
});

test("index.html has the tour buttons beside both theme toggles", () => {
  const html = read("web/index.html");
  const foot = html.slice(html.indexOf('<div class="sb-foot">'), html.indexOf("</aside>", html.indexOf('<div class="sb-foot">')));
  assert.match(foot, /id="tour-btn"[^>]*data-tip="Studio tour"[^>]*data-tip-pos="top"/);
  assert.ok(foot.indexOf('id="tour-btn"') < foot.indexOf('id="theme"'), "tour button sits right before the theme toggle");
  const rail = html.slice(html.indexOf('<div class="rail-foot">'), html.indexOf("</nav>", html.indexOf('<div class="rail-foot">')));
  assert.match(rail, /id="tour-rail"/);
  assert.ok(rail.indexOf('id="tour-rail"') < rail.indexOf('id="theme-rail"'));
  for (const id of ["tour-btn", "tour-rail"]) assert.equal(html.split(`id="${id}"`).length - 1, 1, `exactly one #${id}`);
});

test("app.js wires the tour, its buttons and the start_onboarding action", () => {
  const app = read("web/studio/app.js");
  assert.match(app, /import \{ createOnboarding \} from "\.\/onboarding\.js";/);
  assert.match(app, /createOnboarding\(\{/);
  assert.match(app, /ensureStarter:[^\n]*loadStarter\("kino-midnight"\)/);
  assert.match(app, /openProducer: \(\) => assistant\.setOpen\(true, \{ focus: false \}\)/);
  assert.match(app, /\["tour-btn", "tour-rail"\]/);
  assert.match(app, /start_onboarding: \(\{ step \} = \{\}\) => \{ onboarding\.start\(/);
  assert.match(app, /onboarding\.autoStart\(\)/);
});

test("the Producer prompt lists start_onboarding and the CSS styles the tour in both themes", () => {
  assert.match(read("server/prompt.py"), /\{"action":"start_onboarding"/);
  const css = read("web/studio/app.css");
  for (const sel of [".ob-root", ".ob-backdrop", ".ob-spot", ".ob-card", ".ob-mascot", ".ob-dots", ".ob-tip", ".ob-next"]) {
    assert.ok(css.includes(sel), `missing ${sel}`);
  }
  assert.ok(!css.includes(".ob-lang"), "no language switcher styles");
  const js = read("web/studio/onboarding.js");
  assert.doesNotMatch(js, /ob-lang|data-lang|overtone\.onboarding\.lang|[\u0400-\u04FF]/, "no language switcher or Russian copy");
  for (const k of ["ob-blink", "ob-flow", "ob-bounce", "ob-breathe"]) assert.match(css, new RegExp(`@keyframes ${k}\\b`));
  assert.match(css, /cubic-bezier\(\.22, 1, \.36, 1\)/);
  const tour = css.slice(css.indexOf("Mascot onboarding tour"));
  assert.match(tour, /@media \(prefers-reduced-motion: reduce\)/);
  assert.doesNotMatch(tour, /#[0-9a-fA-F]{3,8}\b/, "tour CSS uses theme tokens");
  const dark = css.slice(css.indexOf('[data-theme="dark"] {'), css.indexOf("}", css.indexOf('[data-theme="dark"] {')));
  assert.match(dark, /--ob-mascot:/);
  assert.match(dark, /--ob-dim:/);
});

test("touched files carry no em dashes, private paths or private IPs", () => {
  const priv = /\/Users\/|\/opt\/homebrew|\/home\/[a-z]|\b192\.168\.\d+\.\d+|\b10\.\d+\.\d+\.\d+\b|\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+/;
  for (const f of TOUCHED) {
    const src = read(f);
    assert.ok(!src.includes(EM_DASH), `${f} has an em dash`);
    if (f !== "tests/onboarding.test.mjs") assert.doesNotMatch(src, priv, `${f} has a private path or IP`);
  }
});
