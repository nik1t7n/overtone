// v0.5 Vibe UX integration: HTML hooks, CSS for both themes, module wiring and repo hygiene.
// node --test tests/v05_ui_integration.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const TOUCHED = ["web/studio/vibe.js", "web/studio/app.js", "web/index.html", "web/studio/app.css", "tests/v05_ui_integration.test.mjs"];

test("index.html carries the Sound Lab button, its popover and the spectrum canvas", () => {
  const html = read("web/index.html");
  const head = html.slice(html.indexOf('<header class="vv-head">'), html.indexOf("</header>", html.indexOf('<header class="vv-head">')));
  assert.match(head, /id="vv-lab"/, "Sound Lab button lives in .vv-head");
  assert.ok(head.indexOf('id="vv-lab"') < head.indexOf('id="vv-starters"'), "Sound Lab sits right before + Starter");
  assert.match(html, /<div class="popover lab-pop" id="lab-pop" popover/);
  const strip = html.slice(html.indexOf('id="dsp-strip"'), html.indexOf("</footer>", html.indexOf('id="dsp-strip"')));
  assert.match(strip, /<canvas class="dsp-spec" id="dsp-spectrum" width="120" height="24" aria-hidden="true"><\/canvas>/);
  assert.ok(strip.indexOf('id="dsp-spectrum"') < strip.indexOf('id="sf-dot"'), "spectrum comes right before the SoundFont dot");
  for (const id of ["vv-lab", "lab-pop", "dsp-spectrum"]) assert.equal(html.split(`id="${id}"`).length - 1, 1, `exactly one #${id}`);
});

test("app.css styles every v0.5 component", () => {
  const css = read("web/studio/app.css");
  const selectors = [
    ".prk-chain-bar", ".prk-scope", ".prk-rand", ".prk-lock", ".prk-row.is-locked",
    ".as-focus-bar", ".as-focus-chip", ".as-keep-btn", ".as-discard-btn", ".as-verdict", ".as-listen",
    ".vch.is-focused", ".vv-row.is-focused", ".vv-sec.is-focused",
    ".lab-pop", ".lab-tabs", ".xy-pad", ".xy-puck", ".xy-corner", ".lab-mutate-grid", ".ec-list", ".ec-row",
    ".crate-drop", ".crate-pads", ".crate-pad", ".dsp-spec", ".dec-lite-btn",
  ];
  for (const sel of selectors) assert.ok(css.includes(sel), `missing ${sel}`);
  // Colours come from the theme tokens, so light and dark both follow [data-theme].
  assert.match(css, /\[data-theme="dark"\]\s*\{/);
  const v05 = css.slice(css.indexOf("v0.5: FX chains"));
  assert.ok(v05.length > 0);
  assert.doesNotMatch(v05, /#[0-9a-fA-F]{3,8}\b/, "v0.5 CSS uses theme variables, not raw hex colours");
});

test("vibe.js, app.js and plugin_rack_ui.js parse", () => {
  for (const f of ["web/studio/vibe.js", "web/studio/app.js", "web/studio/plugin_rack_ui.js"]) {
    execFileSync(process.execPath, ["--check", join(ROOT, f)], { stdio: "pipe" });
  }
});

test("every name vibe.js imports from the v0.5 modules is exported there", async () => {
  const src = read("web/studio/vibe.js");
  for (const mod of ["export_pro.js", "fx_chains.js", "ear_candy.js", "atmosphere.js", "theory.js"]) {
    const m = src.match(new RegExp(`import \\{([^}]+)\\} from "\\./${mod.replace(".", "\\.")}"`));
    assert.ok(m, `vibe.js imports ${mod}`);
    const names = m[1].split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean);
    const exp = await import(join(ROOT, "web/studio", mod));
    for (const n of names) assert.ok(n in exp, `${mod} exports ${n}`);
  }
});

test("vibe.js wires focus, export pro, preview, spectrum and the Sound Lab", () => {
  const src = read("web/studio/vibe.js");
  for (const needle of [
    "_focus: focus", "!data.overrideFocus", "hooks.onFocusChange?.(", "getFocus: focusCopy", "clearFocus:", "discardVersion:",
    "renderMasterWav:", "encodeWav16(", "exportStemsZip(ir, rendered", "makeSeamlessLoopPcm(", "exportAbletonAlsBytes(ir)",
    '"Seamless Loop", "WAV · tail-wrapped"', '"Stems Bundle", "WAVs + MIDI + ALS", "ZIP"', '"Ableton Live", "Tracks, notes & locators", "ALS"',
    "buildContextPreviewNotes(ir", "onParamLocksChange:", "applyFxChain: (layer, chain, scope)",
    "ctx.createAnalyser()", "createSpectrumAnalyzer(analyser", "stepOrbit(", "computeAtmosphereDsp(", "mutateSongScoped(ir",
    "renderEarCandyAudioBuffer(", "sliceAudioTransients(", "is-focused", 'el("div", "lab-tabs")',
  ]) assert.ok(src.includes(needle), `vibe.js: ${needle}`);
});

test("app.js has full Producer action parity and the new assistant hooks", () => {
  const src = read("web/studio/app.js");
  for (const action of ["apply_fx_chain:", "set_atmosphere:", "mutate_song:", "add_ear_candy:", "listen_and_improve:", "pin_reference_role:", "set_focus:"]) {
    assert.ok(src.includes(action), `action ${action}`);
  }
  for (const fmt of ['"stems_zip"', '"loop_wav"', '"als"']) assert.ok(src.includes(fmt), `export_audio ${fmt}`);
  for (const hook of ["getFocus: () => vibe.getFocus()", "clearFocus: () => vibe.clearFocus()", "currentVersion: () => vibe.versionsInfo().current",
    "discardVersion: (prevV, curV) => vibe.discardVersion(prevV, curV)", "renderMasterWav:", "onFocusChange: (f) => assistant?.setFocus?.(f)", "/api/taste/pin"]) {
    assert.ok(src.includes(hook), `hook ${hook}`);
  }
});

test("touched files hold no em dash, private path or private IP", () => {
  const emDash = String.fromCharCode(0x2014);
  const privatePath = new RegExp(["/Us" + "ers/", "/ho" + "me/", "C:\\\\Us" + "ers"].join("|"));
  const privateIp = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;
  for (const f of TOUCHED) {
    const text = read(f);
    assert.ok(!text.includes(emDash), `${f} has an em dash`);
    assert.doesNotMatch(text, privatePath, `${f} has a private path`);
    assert.doesNotMatch(text, privateIp, `${f} has a private IP`);
  }
});
