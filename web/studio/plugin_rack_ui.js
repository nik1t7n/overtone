// Layer plugin rack inside #fx-pop: Tone (quick sliders), FX Rack (3-band EQ, dynamics, space and character) and
// Synth (the 3xOsc subtractive synth). Sliders change sound live through onFxChange / onSynthChange with
// { commit: false } and commit one version on release with { commit: true, label }. The DOM is built once per open;
// live edits only touch the control being moved.
import * as dspMod from "./dsp.js";
import { INSTRUMENT_MAP } from "./sound.js";
import { FX_CHAINS, FX_CATEGORIES, applyFxChain, randomizeLockedFx, isParamLocked, toggleParamLock } from "./fx_chains.js";

const FX_FALLBACK = { drive: 0, chorus: 0, delay: 0, reverb: 0, sustain: 0.5, tone: 0.5, pan: 0, eqLow: 0, eqMid: 0, eqHigh: 0, punch: 0, comp: 0, lofi: 0, width: 1, reverbType: "hall" };
const RACK_KEYS = ["eqLow", "eqMid", "eqHigh", "punch", "comp", "lofi", "width", "reverbType"];
// Every FX key, the rack ones included, whether or not dsp.js already knows them.
export function readFx(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const base = typeof dspMod.resolveFx === "function" ? dspMod.resolveFx(src) : { ...(dspMod.FX_DEFAULTS || FX_FALLBACK), ...dspMod.normalizeFx(src) };
  const out = { ...FX_FALLBACK, ...base };
  for (const k of RACK_KEYS) if (!(k in base) && src[k] != null) out[k] = src[k];
  return out;
}
export function rackIsCustom(raw) {
  const f = readFx(raw);
  return Math.abs(f.eqLow) > 0.05 || Math.abs(f.eqMid) > 0.05 || Math.abs(f.eqHigh) > 0.05 || Math.abs(f.punch) > 0.005
    || f.comp > 0.005 || f.lofi > 0.005 || Math.abs(f.width - 1) > 0.005 || (f.reverbType && f.reverbType !== "hall");
}

const SYNTH_LABELS = {
  supersaw: "Anthem Supersaw", sub_3xosc: "3xOsc Deep Sub", warm_juno: "Warm Juno Pad", acid_303: "Acid 303 Bass", pluck_arp: "Silky Pluck Arp",
  reese_bass: "Dark Reese Bass", glass_bell: "Crystal Bell", hyper_lead: "Soaring Lead", chill_keys: "Lo-Fi Keys", retro_brass: "80s Poly Brass",
};
let synthMod = null, synthLoading = null;
// synth_plugin.js loads on demand so the rack works (minus the Synth tab) wherever the module is absent.
export function loadSynthModule() {
  if (synthMod) return Promise.resolve(synthMod);
  synthLoading ||= import("./synth_plugin.js").then((m) => (synthMod = m)).catch(() => { synthLoading = null; return null; });
  return synthLoading;
}
export const isSynthLayer = (layer) => layer?.instrument === "synth_plugin" || INSTRUMENT_MAP[layer?.instrument]?.category === "synths";
const presetLabel = (p) => p?.label || SYNTH_LABELS[p?.id] || p?.name || p?.id || "Preset";

let lastTab = "tone";

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const btn = (cls, text, onclick, tip) => { const b = el("button", cls, text); b.type = "button"; if (onclick) b.onclick = onclick; if (tip) b.dataset.tip = tip; return b; };
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const pct = (v) => `${Math.round(v * 100)}%`;
const signedPct = (v) => { const n = Math.round(v * 100); return n === 0 ? "0" : `${n > 0 ? "+" : ""}${n}%`; };
const db = (v) => { const n = Math.round(v * 10) / 10; return n === 0 ? "0 dB" : `${n > 0 ? "+" : ""}${n} dB`; };
const panFmt = (v) => { const n = Math.round(v * 100); return n === 0 ? "C" : n < 0 ? `L${-n}` : `R${n}`; };
const secFmt = (v) => (v < 1 ? `${Math.round(v * 1000)} ms` : `${v.toFixed(2)} s`);
const hzFmt = (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : `${Math.round(v)}`);

// One slider row. ui values are integers between min and max; get/set convert to the stored value.
// center: a value the fill grows from (EQ, pan, punch); log: an exponential map for frequency and time.
function slider({ label, min, max, value, fmt, center = null, log = null, onInput, onCommit, tip, locked = false, onToggleLock = null }) {
  const row = el("label", `prk-row${center != null ? " ctr" : ""}${locked ? " is-locked" : ""}`);
  if (tip) row.dataset.tip = tip;
  const inp = el("input"); inp.type = "range";
  const toUi = log ? (v) => Math.round((Math.log(v / log[0]) / Math.log(log[1] / log[0])) * 1000) : (v) => v;
  const fromUi = log ? (u) => log[0] * (log[1] / log[0]) ** (u / 1000) : (u) => u;
  inp.min = log ? "0" : String(min); inp.max = log ? "1000" : String(max); inp.step = "1";
  const out = el("output", "", "");
  const show = (v) => {
    const u = toUi(v); inp.value = String(u);
    const lo = Number(inp.min), hi = Number(inp.max), p = ((u - lo) / (hi - lo)) * 100;
    if (center != null) { const m = ((toUi(center) - lo) / (hi - lo)) * 100; inp.style.setProperty("--a", `${Math.min(m, p)}%`); inp.style.setProperty("--b", `${Math.max(m, p)}%`); }
    else inp.style.setProperty("--v", `${p}%`);
    out.textContent = fmt(v);
  };
  show(value);
  inp.setAttribute("aria-label", label);
  inp.oninput = () => { const v = fromUi(Number(inp.value)); show(v); onInput(v); };
  inp.onchange = () => onCommit?.(fromUi(Number(inp.value)));
  if (center != null) inp.ondblclick = () => { show(center); onInput(center); onCommit?.(center); };
  const lbl = el("span", "", label);
  row.append(lbl, inp, out);
  if (onToggleLock) {
    const lb = btn("prk-lock", "", (e) => {
      e.preventDefault(); e.stopPropagation();
      const next = onToggleLock();
      row.classList.toggle("is-locked", Boolean(next));
      lb.setAttribute("aria-pressed", String(Boolean(next)));
    }, "Lock parameter against presets & randomize");
    lb.setAttribute("aria-pressed", String(Boolean(locked)));
    lb.innerHTML = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
    row.append(lb);
  }
  row.set = show;
  return row;
}

// A pill group; returns the element with .set(value) to move the selection without rebuilding.
function pills(options, value, onPick, cls = "") {
  const g = el("div", `prk-pills${cls ? ` ${cls}` : ""}`);
  const bs = options.map(([v, label, tip]) => {
    const b = btn("prk-pill", label, () => { g.set(v); onPick(v); }, tip);
    b.dataset.v = String(v);
    g.append(b); return b;
  });
  g.set = (v) => { for (const b of bs) b.setAttribute("aria-pressed", String(b.dataset.v === String(v))); };
  g.set(value);
  return g;
}
const group = (title, ...kids) => { const s = el("section", "prk-group"); s.append(el("div", "prk-group-head", title), ...kids); return s; };

export function buildPluginRackTabs({ layer, fx, synth = null, onFxChange, onSynthChange, onAudition, onResetFx, onTabChange, onParamLocksChange } = {}) {
  const root = el("div", "prk");
  let live = { ...readFx(layer?.fx), ...(fx || {}) };
  let paramLocks = { ...(layer?.paramLocks || {}) };
  const name = layer?.name || "Layer";
  const fxInput = (k) => (v) => { live = { ...live, [k]: v }; onFxChange?.(live, { commit: false }); };
  const fxCommit = (k, label) => () => onFxChange?.(live, { commit: true, label: `${name} ${label}` });
  const lockProps = (k) => ({
    locked: isParamLocked({ paramLocks }, k),
    onToggleLock: () => {
      paramLocks = toggleParamLock({ paramLocks }, k).paramLocks || {};
      onParamLocksChange?.(paramLocks);
      return Boolean(paramLocks[k]);
    },
  });
  const sliderRefs = new Map();
  const trackSlider = (k, row) => { sliderRefs.set(k, row); return row; };
  const syncSliders = () => {
    for (const [k, row] of sliderRefs) {
      const v = live[k];
      if (v == null) continue;
      if (["eqLow", "eqMid", "eqHigh"].includes(k)) row.set(Math.round(v * 10));
      else row.set(Math.round(v * 100));
    }
    revType?.set?.(live.reverbType || "hall");
  };

  const showSynth = isSynthLayer(layer);
  const tabs = [["tone", "Tone"], ["rack", "FX Rack"], ...(showSynth ? [["synth", "Synth"]] : [])];
  if (!tabs.some(([id]) => id === lastTab)) lastTab = "tone";
  const bar = el("div", "prk-tabs"); bar.setAttribute("role", "tablist");
  const panels = {};
  const select = (id) => {
    lastTab = id;
    for (const b of bar.children) { const on = b.dataset.tab === id; b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; }
    for (const [k, p] of Object.entries(panels)) p.hidden = k !== id;
    if (id === "synth") fillSynth();
    onTabChange?.(id);
  };
  for (const [id, label] of tabs) {
    const b = btn("prk-tab", label, () => select(id)); b.dataset.tab = id; b.setAttribute("role", "tab");
    bar.append(b);
  }

  // ---------- Tone: the quick Vibe sliders
  const tone = el("div", "prk-panel prk-tone");
  const toneDefs = [
    ["drive", "Drive", pct], ["chorus", "Chorus", pct], ["delay", "Echo", pct], ["reverb", "Space", pct],
    ["sustain", "Ring", pct], ["tone", "Tone", pct],
  ];
  for (const [k, label, fmt] of toneDefs) {
    tone.append(trackSlider(k, slider({ label, min: 0, max: 100, value: Math.round(live[k] * 100), fmt: (u) => fmt(u / 100), onInput: (u) => fxInput(k)(u / 100), onCommit: fxCommit(k, label.toLowerCase()), ...lockProps(k) })));
  }
  tone.append(trackSlider("pan", slider({ label: "Pan", min: -100, max: 100, value: Math.round(live.pan * 100), center: 0, fmt: (u) => panFmt(u / 100), onInput: (u) => fxInput("pan")(u / 100), onCommit: fxCommit("pan", "pan"), ...lockProps("pan") })));
  panels.tone = tone;

  // ---------- FX Rack: 1-click Chains (partial scopes + param locks) + insert modules
  const rack = el("div", "prk-panel prk-rack");
  let chainScope = "all";
  const chainBar = el("div", "prk-chain-bar");
  const chainSel = el("select", "prk-select prk-chain-sel");
  chainSel.setAttribute("aria-label", "FX Chain preset");
  chainSel.append(new Option("FX Chain preset...", ""));
  for (const cat of FX_CATEGORIES) {
    const list = FX_CHAINS.filter((c) => c.category === cat);
    if (!list.length) continue;
    const og = document.createElement("optgroup");
    og.label = cat.charAt(0).toUpperCase() + cat.slice(1);
    for (const c of list) og.append(new Option(c.name, c.id));
    chainSel.append(og);
  }
  chainSel.onchange = () => {
    const cid = chainSel.value;
    if (!cid) return;
    const res = applyFxChain({ fx: live, paramLocks }, cid, { scope: chainScope });
    if (res?.fx) {
      live = { ...readFx(res.fx) };
      syncSliders();
      onFxChange?.(live, { commit: true, label: `${name} ${res.chain?.name || cid}` });
    }
    chainSel.value = "";
  };
  const randBtn = btn("prk-rand", "Shuffle", () => {
    const seed = (Date.now() ^ Math.floor(Math.random() * 1e6)) >>> 0;
    const res = randomizeLockedFx({ fx: live, paramLocks }, seed, { scope: chainScope });
    if (res?.fx) {
      live = { ...readFx(res.fx) };
      syncSliders();
      onFxChange?.(live, { commit: true, label: `${name} randomized FX` });
    }
  }, "Randomize unlocked FX parameters");
  chainBar.append(chainSel, randBtn);
  const scopePills = pills([
    ["all", "All", "Apply full chain"],
    ["eq_only", "EQ", "Only EQ & Tone"],
    ["space_only", "Space", "Only Reverb, Echo, Chorus & Width"],
    ["color_only", "Color", "Only Drive, Punch, OTT & Lo-Fi"],
  ], chainScope, (v) => { chainScope = v; }, "prk-scope");

  const eq = ["eqLow", "eqMid", "eqHigh"].map((k, i) => trackSlider(k, slider({
    label: ["Low", "Mid", "High"][i], min: -120, max: 120, value: Math.round(live[k] * 10), center: 0, fmt: (u) => db(u / 10),
    onInput: (u) => fxInput(k)(u / 10), onCommit: fxCommit(k, `EQ ${["low", "mid", "high"][i]}`), ...lockProps(k),
  })));
  const dyn = [
    trackSlider("punch", slider({ label: "Punch", min: -100, max: 100, value: Math.round(live.punch * 100), center: 0, fmt: (u) => signedPct(u / 100), onInput: (u) => fxInput("punch")(u / 100), onCommit: fxCommit("punch", "punch"), tip: "Transient shaper", ...lockProps("punch") })),
    trackSlider("comp", slider({ label: "OTT", min: 0, max: 100, value: Math.round(live.comp * 100), fmt: (u) => pct(u / 100), onInput: (u) => fxInput("comp")(u / 100), onCommit: fxCommit("comp", "crunch"), tip: "Multiband crunch compressor", ...lockProps("comp") })),
  ];
  const revType = pills([["hall", "Hall"], ["room", "Room"], ["plate", "Plate"], ["gated", "Gated"]], live.reverbType || "hall", (v) => {
    live = { ...live, reverbType: v };
    onFxChange?.(live, { commit: true, label: `${name} ${v} reverb` });
  }, "prk-rev");
  const space = [
    revType,
    trackSlider("lofi", slider({ label: "Lo-Fi", min: 0, max: 100, value: Math.round(live.lofi * 100), fmt: (u) => pct(u / 100), onInput: (u) => fxInput("lofi")(u / 100), onCommit: fxCommit("lofi", "lo-fi"), tip: "Vinyl and bit crunch", ...lockProps("lofi") })),
    trackSlider("width", slider({ label: "Width", min: 0, max: 200, value: Math.round(live.width * 100), center: 100, fmt: (u) => (u === 0 ? "Mono" : pct(u / 100)), onInput: (u) => fxInput("width")(u / 100), onCommit: fxCommit("width", "width"), ...lockProps("width") })),
  ];
  rack.append(group("Chain", chainBar, scopePills), group("EQ", ...eq), group("Dynamics", ...dyn), group("Space", ...space));
  panels.rack = rack;

  // ---------- Synth: filled when the tab opens (the module may still be loading)
  const synthPanel = el("div", "prk-panel prk-synth");
  let synthFilled = false;
  panels.synth = synthPanel;
  function fillSynth() {
    if (synthFilled || !showSynth) return;
    synthFilled = true;
    synthPanel.replaceChildren(el("div", "prk-note", "Loading synth..."));
    loadSynthModule().then((mod) => {
      synthPanel.replaceChildren();
      if (!mod?.normalizeSynthPatch) { synthPanel.append(el("div", "prk-note", "Synth engine unavailable")); synthFilled = false; return; }
      buildSynth(mod);
    });
  }

  function buildSynth(mod) {
    const presets = Array.isArray(mod.SYNTH_PRESETS) ? mod.SYNTH_PRESETS : [];
    const presetPatch = (p) => mod.normalizeSynthPatch({ ...p, ...(p.patch || {}), preset: p.id });
    const onPlugin = layer?.instrument === "synth_plugin";
    if (!onPlugin) {
      const sw = btn("prk-switch", "Switch to 3xOsc Synth", () => {
        const first = presets.find((p) => p.id === synth?.preset) || presets[0];
        onSynthChange?.(first ? presetPatch(first) : mod.normalizeSynthPatch(synth || {}), { commit: true, setInstrument: true, label: `${name} on 3xOsc Synth` });
      });
      const grid = el("div", "prk-presets");
      for (const p of presets) grid.append(btn("prk-preset", presetLabel(p), () => onSynthChange?.(presetPatch(p), { commit: true, setInstrument: true, label: `${name} ${presetLabel(p)}` })));
      synthPanel.append(sw, grid);
      return;
    }
    let patch = mod.normalizeSynthPatch(synth || layer?.synth || {});
    const emit = (commit, label) => onSynthChange?.(patch, commit ? { commit: true, label: `${name} ${label}` } : { commit: false });
    const setPath = (path, v) => {
      const [a, b] = path.split(".");
      patch = b ? { ...patch, [a]: { ...(patch[a] || {}), [b]: v } } : { ...patch, [a]: v };
    };
    const live1 = (path) => (v) => { setPath(path, v); emit(false); };
    const done = (label) => () => emit(true, label);

    // Preset row
    const head = el("div", "prk-synth-head");
    const sel = el("select", "prk-select"); sel.setAttribute("aria-label", "Synth preset");
    for (const p of presets) { const o = new Option(presetLabel(p), p.id); if (p.id === patch.preset) o.selected = true; sel.append(o); }
    if (!presets.some((p) => p.id === patch.preset)) { const o = new Option("Custom", ""); o.selected = true; sel.prepend(o); }
    sel.onchange = () => {
      const p = presets.find((x) => x.id === sel.value); if (!p) return;
      patch = presetPatch(p);
      onSynthChange?.(patch, { commit: true, label: `${name} ${presetLabel(p)}` });
      onAudition?.(patch);
      rebuild();
    };
    const aud = btn("prk-aud", "Play", () => onAudition?.(patch), "Audition");
    head.append(sel, aud);

    const waves = (mod.SYNTH_WAVES || ["sine", "triangle", "sawtooth", "square"]);
    const waveLabel = { sine: "Sin", triangle: "Tri", sawtooth: "Saw", square: "Sq" };
    const oscs = [1, 2, 3].map((n) => {
      const o = patch[`osc${n}`] || {};
      const row = el("div", "prk-osc");
      const wave = pills(waves.map((w) => [w, waveLabel[w] || w]), o.wave, (v) => { setPath(`osc${n}.wave`, v); emit(true, `osc ${n} ${waveLabel[v] || v}`); }, "prk-wave");
      const oct = pills([-2, -1, 0, 1, 2].map((v) => [v, v > 0 ? `+${v}` : String(v)]), Math.round(o.octave || 0), (v) => { setPath(`osc${n}.octave`, v); emit(true, `osc ${n} octave`); }, "prk-oct");
      const lvl = slider({ label: "Level", min: 0, max: 100, value: Math.round((o.level ?? 0.7) * 100), fmt: (u) => pct(u / 100), onInput: (u) => live1(`osc${n}.level`)(u / 100), onCommit: done(`osc ${n} level`) });
      row.append(el("span", "prk-osc-n", `Osc ${n}`), wave, oct, lvl);
      return row;
    });

    const u = patch.unison || {};
    const voices = pills([1, 2, 3, 4, 5].map((v) => [v, String(v)]), Math.round(u.voices || 1), (v) => { setPath("unison.voices", v); emit(true, `unison ${v}`); }, "prk-voices");
    const voicesRow = el("div", "prk-row prk-pillrow"); voicesRow.append(el("span", "", "Voices"), voices);
    const unison = [
      voicesRow,
      slider({ label: "Detune", min: 0, max: 50, value: Math.round(u.detune ?? 0), fmt: (v) => `${Math.round(v)} ct`, onInput: live1("unison.detune"), onCommit: done("unison detune") }),
      slider({ label: "Spread", min: 0, max: 100, value: Math.round((u.spread ?? 0.5) * 100), fmt: (v) => pct(v / 100), onInput: (v) => live1("unison.spread")(v / 100), onCommit: done("unison spread") }),
    ];

    const f = patch.filter || {}, env = patch.ampEnv || {};
    const ftypes = (mod.SYNTH_FILTER_TYPES || ["lowpass", "bandpass", "highpass"]);
    const ftLabel = { lowpass: "LP", bandpass: "BP", highpass: "HP" };
    const ftype = pills(ftypes.map((t) => [t, ftLabel[t] || t]), f.type || "lowpass", (v) => { setPath("filter.type", v); emit(true, `${ftLabel[v] || v} filter`); }, "prk-ftype");
    const ftypeRow = el("div", "prk-row prk-pillrow"); ftypeRow.append(el("span", "", "Filter"), ftype);
    const filter = [
      ftypeRow,
      slider({ label: "Cutoff", value: clamp(f.cutoff || 4000, 40, 18000), log: [40, 18000], fmt: hzFmt, onInput: live1("filter.cutoff"), onCommit: done("cutoff") }),
      slider({ label: "Reso", min: 1, max: 180, value: Math.round(clamp((f.resonance ?? 1) * 10, 1, 180)), fmt: (v) => (v / 10).toFixed(1), onInput: (v) => live1("filter.resonance")(v / 10), onCommit: done("resonance") }),
      slider({ label: "Env Amt", min: 0, max: 80, value: Math.round(clamp((f.envAmount ?? 0) / 100, 0, 80)), fmt: (v) => hzFmt(v * 100), onInput: (v) => live1("filter.envAmount")(v * 100), onCommit: done("filter env") }),
      slider({ label: "Attack", value: clamp(env.attack ?? 0.01, 0.001, 2), log: [0.001, 2], fmt: secFmt, onInput: live1("ampEnv.attack"), onCommit: done("attack") }),
      slider({ label: "Decay", value: clamp(env.decay ?? 0.2, 0.01, 3), log: [0.01, 3], fmt: secFmt, onInput: live1("ampEnv.decay"), onCommit: done("decay") }),
      slider({ label: "Sustain", min: 0, max: 100, value: Math.round((env.sustain ?? 0.7) * 100), fmt: (v) => pct(v / 100), onInput: (v) => live1("ampEnv.sustain")(v / 100), onCommit: done("sustain") }),
      slider({ label: "Release", value: clamp(env.release ?? 0.3, 0.01, 4), log: [0.01, 4], fmt: secFmt, onInput: live1("ampEnv.release"), onCommit: done("release") }),
    ];

    const lfo = patch.lfo || {};
    const targets = (mod.SYNTH_LFO_TARGETS || ["cutoff", "pitch", "amp"]);
    const tgt = pills(targets.map((t) => [t, t.charAt(0).toUpperCase() + t.slice(1)]), lfo.target || "cutoff", (v) => { setPath("lfo.target", v); emit(true, `LFO to ${v}`); }, "prk-lfo");
    const tgtRow = el("div", "prk-row prk-pillrow"); tgtRow.append(el("span", "", "Target"), tgt);
    const lfoRows = [
      slider({ label: "Rate", value: clamp(lfo.rate ?? 3, 0.05, 20), log: [0.05, 20], fmt: (v) => `${v < 10 ? v.toFixed(1) : Math.round(v)} Hz`, onInput: live1("lfo.rate"), onCommit: done("LFO rate") }),
      slider({ label: "Depth", min: 0, max: 100, value: Math.round((lfo.depth ?? 0) * 100), fmt: (v) => pct(v / 100), onInput: (v) => live1("lfo.depth")(v / 100), onCommit: done("LFO depth") }),
      tgtRow,
    ];

    synthPanel.append(head, group("Oscillators", ...oscs), group("Unison", ...unison), group("Filter & Env", ...filter), group("LFO", ...lfoRows));
    function rebuild() { synthPanel.replaceChildren(); buildSynth(mod); }
  }

  const foot = el("div", "prk-foot");
  if (onResetFx) foot.append(btn("prk-reset", "Reset FX", () => onResetFx()));

  root.append(bar, tone, rack, synthPanel);
  if (onResetFx) root.append(foot);
  select(lastTab);
  return root;
}
