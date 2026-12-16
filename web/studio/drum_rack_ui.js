// Drum Rack: a step sequencer for one drum layer. Ten voice rows (audition pad, mute / solo, kit source or a dropped
// one-shot, sculpt drawer), a 16th-note grid shaded per beat (left-drag paints, right-drag erases), and a velocity +
// roll lane for the selected voice. It edits the live layer through `ctx` and never owns song state itself:
//   ctx.layer()            the live drum layer (re-read on every use; the song object is replaced on commits)
//   ctx.song()             the live Song IR
//   ctx.layers()           every layer (for the layer switcher)
//   ctx.edit(fn)           mutate the live layer in place and resync playback (no version)
//   ctx.save()             persist the in-place edits quietly (pointer up)
//   ctx.commit(label)      persist as one version (bulk actions)
//   ctx.setKit(id)         switch the layer kit (one version)
//   ctx.audition(voice, vel, { kit, piece })   play one hit right now
//   ctx.previewKit(id)     play a short kick / hat / snare figure on a kit
//   ctx.loadSample(voice, file) -> Promise<id>  decode a dropped one-shot and register it
//   ctx.switchLayer(id)    open another layer (drums stay here, melodic layers go to the Piano Roll)
//   ctx.close()            back to the tracks
//   ctx.toast(text)
import * as drumMod from "./drums.js";
import { sectionSpans, meterBeats, timelineBeats } from "./song_ir.js";

export const RACK_VOICES = ["kick", "snare", "clap", "rim", "ch", "oh", "crash", "ride", "perc", "tom"];
const FALLBACK_LABELS = { kick: "Kick", snare: "Snare", clap: "Clap", rim: "Rim", ch: "Closed Hat", oh: "Open Hat", crash: "Crash", ride: "Ride", perc: "Perc", tom: "Tom" };
const VOICE_COLORS = {
  kick: "var(--layer-4)", snare: "var(--layer-2)", clap: "var(--layer-5)", rim: "var(--layer-6)", ch: "var(--layer-3)",
  oh: "var(--voice-3)", crash: "var(--amber)", ride: "var(--voice-2)", perc: "var(--layer-1)", tom: "var(--voice-4)",
};
const SHORT_KIT = { lofi: "LoFi", trap808: "808", rock: "Rock", house: "909", dnb: "DnB", metal: "Metal", synthwave: "Linn", phonk: "Phonk", jazz: "Jazz", indie: "Indie", acoustic: "Pop", orchestral: "Cine" };

// Sculpt ranges follow the drumPieces contract; defaults are dropped so only real overrides are stored.
const PIECE_DEFAULTS = { kit: "", tune: 0, decay: 1, punch: 0, drive: 0, pan: 0, volume: 1, room: null, muted: false, solo: false, customSampleId: "" };
const SCULPT = [
  { k: "tune", label: "Tune", min: -12, max: 12, step: 1, toUi: (v) => v, fromUi: (u) => u, fmt: (v) => (v === 0 ? "0" : `${v > 0 ? "+" : ""}${v} st`) },
  { k: "decay", label: "Decay", min: 15, max: 200, step: 1, toUi: (v) => Math.round(v * 100), fromUi: (u) => u / 100, fmt: (v) => `${Math.round(v * 100)}%` },
  { k: "punch", label: "Punch", min: -100, max: 100, step: 1, toUi: (v) => Math.round(v * 100), fromUi: (u) => u / 100, fmt: (v) => `${v > 0 ? "+" : ""}${Math.round(v * 100)}%` },
  { k: "drive", label: "Drive", min: 0, max: 100, step: 1, toUi: (v) => Math.round(v * 100), fromUi: (u) => u / 100, fmt: (v) => `${Math.round(v * 100)}%` },
  { k: "pan", label: "Pan", min: -100, max: 100, step: 1, toUi: (v) => Math.round(v * 100), fromUi: (u) => u / 100, fmt: (v) => { const n = Math.round(v * 100); return n === 0 ? "C" : n < 0 ? `L${-n}` : `R${n}`; } },
  { k: "volume", label: "Vol", min: 0, max: 150, step: 1, toUi: (v) => Math.round(v * 100), fromUi: (u) => u / 100, fmt: (v) => `${Math.round(v * 100)}%` },
  { k: "room", label: "Room", min: 0, max: 100, step: 1, toUi: (v) => (v == null ? 0 : Math.round(v * 100)), fromUi: (u) => u / 100, fmt: (v) => (v == null ? "Kit" : `${Math.round(v * 100)}%`) },
];
const CENTERED = new Set(["tune", "punch", "pan"]);

const voiceLabel = (v) => (drumMod.DRUM_VOICE_LABELS || FALLBACK_LABELS)[v] || FALLBACK_LABELS[v] || v;
const kits = () => drumMod.DRUM_KITS || [];
const kitLabel = (id) => kits().find((k) => k.id === id)?.label || id;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const titleCase = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
const cleanLayerName = (l) => {
  const raw = String(l?.name || "").trim();
  if (!raw) return "Studio Drums";
  if (raw === l.id && /^[a-z0-9_-]+$/.test(raw)) return raw === "drums" ? "Studio Drums" : raw.split(/[-_]+/).map(titleCase).join(" ");
  return raw;
};

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const btn = (cls, text, onclick, tip) => {
  const b = el("button", cls, text); b.type = "button";
  if (onclick) b.onclick = onclick;
  if (tip) { b.dataset.ftip = tip; b.setAttribute("aria-label", tip); }
  return b;
};
const SVG = {
  chev: '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M4.2 6.2 8 10l3.8-3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  left: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M9.8 4.2 6 8l3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  right: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M6.2 4.2 10 8l-3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  back: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  sliders: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><circle cx="5.5" cy="4.5" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/><circle cx="10.5" cy="8" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/><circle cx="6.5" cy="11.5" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/></svg>',
  speakerOn: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>',
  speakerOff: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>',
  headphones: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3z"/><path d="M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>',
};

// Mute / solo per piece: any soloed piece silences the unsoloed ones; muted pieces never sound.
export function pieceAudible(layer, voice) {
  const pieces = layer?.drumPieces;
  if (!pieces || typeof pieces !== "object") return true;
  const p = pieces[voice];
  if (p?.muted) return false;
  const anySolo = Object.values(pieces).some((x) => x && x.solo);
  return !anySolo || Boolean(p?.solo);
}

// Every kit a drum layer can sound (its own plus mix-and-match piece kits), for sample preloading.
export function layerKits(layer) {
  const out = new Set();
  if (layer?.drumKit) out.add(layer.drumKit);
  for (const p of Object.values(layer?.drumPieces || {})) if (p?.kit) out.add(p.kit);
  return out;
}

// Write one piece override, keeping only fields that differ from the defaults (an all-default piece is removed).
function writePiece(layer, voice, patch) {
  const cur = { ...(layer.drumPieces?.[voice] || {}) , ...patch };
  const clean = {};
  for (const [k, v] of Object.entries(cur)) {
    if (!(k in PIECE_DEFAULTS)) continue;
    const d = PIECE_DEFAULTS[k];
    if (v === d || v === undefined || (d === "" && !v) || (typeof d === "number" && Math.abs(Number(v) - d) < 1e-6)) continue;
    if (k === "room" && v == null) continue;
    clean[k] = v;
  }
  const pieces = { ...(layer.drumPieces || {}) };
  if (Object.keys(clean).length) pieces[voice] = clean; else delete pieces[voice];
  if (Object.keys(pieces).length) layer.drumPieces = pieces; else delete layer.drumPieces;
}

export function createDrumRack(host, ctx) {
  const st = { bar: 0, bars: 2, barsPicked: false, voice: "kick", sculpt: null, roll: false, fillTurn: 0, mounted: false };
  let cells = new Map();       // `${voice}@${step}` -> cell element
  let columns = [];            // visible column index -> [cells]
  let phCol = -1;
  let paint = null;            // { mode: "add" | "erase" | "roll", voice, touched: Set }
  let velDrag = null;
  let velBars = [];
  const menu = el("div", "popover dr-menu"); menu.setAttribute("popover", "");
  let hoverTimer = 0;

  const L = () => ctx.layer();
  const stepsPerBar = () => Math.max(4, Math.round(meterBeats(ctx.song().meter) * 4));
  const songBars = () => { const s = ctx.song(); return Math.max(1, Math.ceil((timelineBeats(s) || meterBeats(s.meter) * 4) / meterBeats(s.meter) - 1e-9)); };
  const winStart = () => st.bar * stepsPerBar();
  const winLen = () => st.bars * stepsPerBar();
  const hitKey = (voice, step) => `${voice}@${step}`;
  // Columns of the step grid and the velocity lane: one 16th per column, a thin gutter between bars.
  const colTemplate = () => Array.from({ length: st.bars }, () => `repeat(${stepsPerBar()}, minmax(0, 1fr))`).join(" 6px ");
  const hitMap = () => { const m = new Map(); for (const h of L()?.drumHits || []) m.set(hitKey(h.drum, h.step), h); return m; };
  const piece = (voice) => L()?.drumPieces?.[voice] || null;

  function clampWindow() {
    const total = songBars();
    st.bars = total < 2 ? 1 : st.bars;
    st.bar = clamp(st.bar, 0, Math.max(0, total - st.bars));
  }

  // ---------- data edits
  function setHit(voice, step, patch) {
    ctx.edit((layer) => {
      const i = layer.drumHits.findIndex((h) => h.drum === voice && h.step === step);
      if (patch === null) { if (i >= 0) layer.drumHits.splice(i, 1); return; }
      if (i >= 0) layer.drumHits[i] = cleanHit({ ...layer.drumHits[i], ...patch });
      else { layer.drumHits.push(cleanHit({ step, drum: voice, vel: 100, ...patch })); layer.drumHits.sort((a, b) => a.step - b.step); }
    });
  }
  function cleanHit(h) {
    const out = { step: h.step, drum: h.drum, vel: clamp(Math.round(h.vel || 100), 1, 127) };
    const r = Math.round(h.ratchet || 1); if (r >= 2) out.ratchet = clamp(r, 2, 4);
    const o = Number(h.offset) || 0; if (Math.abs(o) > 0.004) out.offset = +clamp(o, -0.45, 0.45).toFixed(3);
    return out;
  }
  function bulk(label, fn) {
    if (L()?.locked) { ctx.toast("Locked - unlock the layer to edit"); return; }
    ctx.edit(fn);
    ctx.commit(label);
    render();
  }

  // ---------- toolbar: strict two-row header (Row 1: Back, Layer, Kit, Sections; Row 2: Bars, Swing, Quick Actions)
  function toolbar() {
    const layer = L();
    const head = el("div", "dr-head");

    // Row 1: Identity & section navigation (never wraps)
    const top = el("div", "dr-top");
    const close = btn("dr-back dr-close", "Tracks", () => ctx.close(), "Back to tracks  Esc");
    close.insertAdjacentHTML("afterbegin", SVG.back);

    const layerPick = btn("dr-select dr-layer", "", (e) => openLayerMenu(e.currentTarget), "Switch instrument");
    layerPick.append(el("span", "dr-layer-name", cleanLayerName(layer))); layerPick.insertAdjacentHTML("beforeend", SVG.chev);
    layerPick.setAttribute("aria-haspopup", "menu");

    const kitPick = btn("dr-select dr-kit", "", (e) => openKitMenu(e.currentTarget, null), "Change studio drum kit");
    kitPick.append(el("span", "", kitLabel(layer.drumKit))); kitPick.insertAdjacentHTML("beforeend", SVG.chev);
    kitPick.setAttribute("aria-haspopup", "menu");

    const secs = el("div", "dr-secs");
    const spanList = sectionSpans(ctx.song());
    const bpb = meterBeats(ctx.song().meter);
    const winFrom = st.bar, winTo = st.bar + st.bars;
    for (const s of spanList) {
      const b0 = Math.round(s.start / bpb), b1 = Math.round(s.end / bpb);
      const on = winFrom >= b0 && winFrom < b1;
      const b = btn(`dr-sectab${on ? " on" : ""}`, s.name, () => { st.bar = b0; clampWindow(); render(); });
      b.setAttribute("aria-pressed", String(on));
      secs.append(b);
    }
    if (spanList.length < 2) secs.hidden = true;

    const help = btn("dr-help", "?", null, "Click or drag: add · Right-click: erase · Drop .wav/.mp3 on a row · Esc: back");
    top.append(close, el("span", "dr-sep"), layerPick, kitPick, secs, help);

    // Row 2: Bar window, Swing, and Pattern actions (single clean line)
    const sub = el("div", "dr-sub");
    const nav = el("div", "dr-nav");
    const prev = btn("dr-icon", "", () => { st.bar -= 1; clampWindow(); render(); }, "Previous bar");
    prev.innerHTML = SVG.left; prev.disabled = st.bar <= 0;
    const next = btn("dr-icon", "", () => { st.bar += 1; clampWindow(); render(); }, "Next bar");
    next.innerHTML = SVG.right; next.disabled = st.bar + st.bars >= songBars();
    const lbl = el("span", "dr-nav-lbl", st.bars === 2 ? `Bar ${winFrom + 1}-${winTo}` : `Bar ${winFrom + 1}`);
    const span = el("div", "dr-seg");
    for (const n of [1, 2]) {
      const b = btn(st.bars === n ? "on" : "", `${n}B`, () => { st.bars = n; st.barsPicked = true; clampWindow(); render(); }, n === 1 ? "Show 1 bar (16 steps)" : "Show 2 bars (32 steps)");
      b.setAttribute("aria-pressed", String(st.bars === n));
      if (n === 2 && songBars() < 2) b.disabled = true;
      span.append(b);
    }
    nav.append(prev, lbl, next, span);

    const swing = el("label", "dr-swing"); swing.dataset.ftip = "Swing feel on off-beat 16ths";
    const swIn = el("input"); swIn.type = "range"; swIn.min = "0"; swIn.max = "65"; swIn.step = "1";
    const swOut = el("output", "", "");
    const setSw = (pct) => { swIn.value = String(pct); swIn.style.setProperty("--v", `${(pct / 65) * 100}%`); swOut.textContent = `${pct}%`; };
    setSw(Math.round(clamp((layer.swing || 0) * 100, 0, 65)));
    swIn.setAttribute("aria-label", "Swing");
    swIn.oninput = () => { const pct = Number(swIn.value); setSw(pct); ctx.edit((x) => { x.swing = pct / 100; }); };
    swIn.onchange = () => ctx.commit(`${L().name} swing ${swIn.value}%`);
    swing.append(el("span", "", "Swing"), swIn, swOut);

    const acts = el("div", "dr-acts");
    acts.append(
      btn("dr-act", "Fill", () => addFill(), "Add a drum fill at the end of the bar"),
      btn("dr-act", "Humanize", () => humanize(), "Add natural human velocity and timing"),
      btn("dr-act", "Copy", () => copyBar(), `Copy bar ${winFrom + 1} into bar ${winFrom + 2}`),
      btn("dr-act dr-act-danger", "Clear", () => clearView(), "Clear all hits in the visible bars"),
    );

    sub.append(nav, el("span", "dr-sep"), swing, el("span", "grow"), acts);
    head.append(top, sub);
    return head;
  }

  // ---------- menus
  function placeMenu(anchor) {
    menu.showPopover();
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(12, Math.min(r.left, innerWidth - menu.offsetWidth - 12))}px`;
    menu.style.top = `${Math.max(12, Math.min(r.bottom + 6, innerHeight - menu.offsetHeight - 12))}px`;
  }
  const menuItem = (label, on, fn, cls = "") => {
    const b = btn(`dr-menu-item${cls ? ` ${cls}` : ""}`, label, fn);
    b.setAttribute("aria-pressed", String(Boolean(on)));
    return b;
  };

  // voice === null: the layer kit. Otherwise the piece source: a kit for this voice only, or a custom one-shot.
  function openKitMenu(anchor, voice) {
    menu.replaceChildren();
    const layer = L();
    const cur = voice ? (piece(voice)?.kit || "") : layer.drumKit;
    if (voice) {
      menu.append(el("div", "dr-menu-cat", voiceLabel(voice)));
      menu.append(menuItem(`Layer kit · ${kitLabel(layer.drumKit)}`, !cur && !piece(voice)?.customSampleId, () => {
        ctx.edit((x) => writePiece(x, voice, { kit: "", customSampleId: "" }));
        ctx.commit(`${voiceLabel(voice)} back to ${kitLabel(layer.drumKit)}`);
        ctx.audition(voice, 112, { piece: piece(voice) });
        menu.hidePopover(); render();
      }));
    }
    for (const k of kits()) {
      const it = menuItem(k.label, k.id === cur, () => {
        clearTimeout(hoverTimer);
        if (voice) {
          ctx.edit((x) => writePiece(x, voice, { kit: k.id === layer.drumKit ? "" : k.id, customSampleId: "" }));
          ctx.commit(`${voiceLabel(voice)} from ${k.label}`);
          ctx.audition(voice, 112, { piece: piece(voice) });
        } else {
          ctx.setKit(k.id);
        }
        menu.hidePopover(); render();
      });
      it.onpointerenter = () => {
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => {
          if (voice) ctx.audition(voice, 110, { kit: k.id, piece: { ...(piece(voice) || {}), kit: k.id, customSampleId: "" } });
          else ctx.previewKit(k.id);
        }, 140);
      };
      it.onpointerleave = () => clearTimeout(hoverTimer);
      menu.append(it);
    }
    if (voice) {
      const custom = piece(voice)?.customSampleId;
      const up = menuItem(custom ? "Replace one-shot..." : "Upload one-shot...", Boolean(custom), () => { menu.hidePopover(); pickFile(voice); }, "dr-menu-up");
      menu.append(up);
    }
    placeMenu(anchor);
  }

  function openLayerMenu(anchor) {
    menu.replaceChildren();
    const curId = L().id;
    for (const l of ctx.layers()) {
      if (l.role === "stem" || l.instrument === "stem") continue;
      menu.append(menuItem(l.name, l.id === curId, () => { menu.hidePopover(); if (l.id !== curId) ctx.switchLayer(l.id); }));
    }
    placeMenu(anchor);
  }

  function pickFile(voice) {
    const inp = el("input"); inp.type = "file"; inp.accept = "audio/*,.wav,.mp3,.ogg,.flac,.aif,.aiff";
    inp.onchange = () => { const f = inp.files?.[0]; if (f) loadSample(voice, f); };
    inp.click();
  }
  async function loadSample(voice, file) {
    if (L()?.locked) { ctx.toast("Locked - unlock the layer to edit"); return; }
    try {
      const id = await ctx.loadSample(voice, file);
      if (!id) return;
      ctx.edit((x) => writePiece(x, voice, { customSampleId: id }));
      ctx.commit(`${voiceLabel(voice)} one-shot ${file.name}`.slice(0, 80));
      ctx.audition(voice, 115, { piece: piece(voice) });
      render();
    } catch (e) { ctx.toast(String(e?.message || e)); }
  }

  // ---------- grid
  function beatRuler() {
    const ruler = el("div", "dr-ruler");
    const left = el("div", "dr-ruler-left");
    const pieces = L()?.drumPieces || {};
    const anyPieceSolo = Object.values(pieces).some((x) => x?.solo);
    const anyPieceMuted = Object.values(pieces).some((x) => x?.muted);
    left.append(el("span", "dr-ruler-title", "Sound"));
    if (anyPieceSolo || anyPieceMuted) {
      const rst = btn("dr-ruler-reset", "Show all", () => {
        ctx.edit((x) => { for (const v of RACK_VOICES) if (x.drumPieces?.[v]) writePiece(x, v, { muted: false, solo: false }); });
        ctx.save(); render();
      }, "Reset mute and solo on all drum voices");
      left.append(rst);
    }
    const ticks = el("div", "dr-ruler-steps");
    ticks.style.setProperty("--cols", colTemplate());
    const spb = stepsPerBar(), s0 = winStart();
    for (let i = 0; i < winLen(); i++) {
      const step = s0 + i, inBar = step % spb;
      if (inBar === 0 && i > 0) ticks.append(el("span", "dr-gap"));
      const beat = Math.floor(inBar / 4) + 1;
      const barNum = Math.floor(step / spb) + 1;
      const text = inBar === 0 ? `${barNum}.1` : inBar % 4 === 0 ? `${beat}` : "";
      ticks.append(el("span", `dr-tick${inBar === 0 ? " is-bar" : inBar % 4 === 0 ? " is-beat" : ""}`, text));
    }
    ruler.append(left, ticks);
    return ruler;
  }

  function stripFor(voice) {
    const p = piece(voice) || {};
    const vName = voiceLabel(voice);
    const strip = el("div", "dr-strip");
    const pad = btn("dr-pad", "", () => { select(voice); auditionFlash(voice, pad); }, `Preview ${vName}`);
    pad.append(el("span", "dr-dot"), el("span", "dr-vname", vName));

    const muteBtn = btn(`dr-tog muted${p.muted ? " on" : ""}`, "", () => {
      ctx.edit((x) => writePiece(x, voice, { muted: !piece(voice)?.muted }));
      ctx.save(); render();
    }, p.muted ? `Turn on ${vName}` : `Turn off ${vName}`);
    muteBtn.innerHTML = p.muted ? SVG.speakerOff : SVG.speakerOn;
    muteBtn.setAttribute("aria-pressed", String(Boolean(p.muted)));

    const soloBtn = btn(`dr-tog solo${p.solo ? " on" : ""}`, "", () => {
      ctx.edit((x) => writePiece(x, voice, { solo: !piece(voice)?.solo }));
      ctx.save(); render();
    }, p.solo ? `Stop listening only to ${vName}` : `Listen only to ${vName}`);
    soloBtn.innerHTML = SVG.headphones;
    soloBtn.setAttribute("aria-pressed", String(Boolean(p.solo)));

    const srcText = p.customSampleId ? "WAV" : SHORT_KIT[p.kit] || (p.kit ? kitLabel(p.kit).slice(0, 5) : "Kit");
    const src = btn(`dr-src${p.kit || p.customSampleId ? " is-set" : ""}`, srcText, (e) => openKitMenu(e.currentTarget, voice),
      p.customSampleId ? `Custom sample for ${vName} · drop audio to replace` : p.kit ? `${kitLabel(p.kit)} ${vName.toLowerCase()} · click to change` : `Swap ${vName.toLowerCase()} kit or drop .wav/.mp3`);
    const sculpted = SCULPT.some((d) => p[d.k] != null && p[d.k] !== PIECE_DEFAULTS[d.k]);
    const sc = btn(`dr-icon dr-sculpt${sculpted ? " is-set" : ""}`, "", () => { st.sculpt = st.sculpt === voice ? null : voice; render(); }, `Sculpt ${vName} tone (Tune, Punch, Drive, Room)`);
    sc.innerHTML = SVG.sliders; sc.setAttribute("aria-pressed", String(st.sculpt === voice));
    strip.append(pad, muteBtn, soloBtn, src, sc);
    return strip;
  }

  function auditionFlash(voice, node) {
    ctx.audition(voice, 112, { piece: piece(voice) });
    const row = node.closest(".dr-row") || node;
    row.classList.remove("flash"); void row.offsetWidth; row.classList.add("flash");
  }

  function select(voice) {
    if (st.voice === voice) return;
    st.voice = voice;
    for (const r of host.querySelectorAll(".dr-row")) r.classList.toggle("sel", r.dataset.voice === voice);
    renderLane();
  }

  function paintCellView(cell, hit) {
    cell.classList.toggle("on", Boolean(hit));
    if (hit) {
      cell.style.setProperty("--vel", (hit.vel / 127).toFixed(3));
      cell.style.setProperty("--off", String(hit.offset || 0));
      if ((hit.ratchet || 1) > 1) cell.dataset.r = `${hit.ratchet}x`; else delete cell.dataset.r;
    } else { cell.style.removeProperty("--vel"); cell.style.removeProperty("--off"); delete cell.dataset.r; }
  }

  function gridRow(voice, hits) {
    const row = el("div", `dr-row${st.voice === voice ? " sel" : ""}${pieceAudible(L(), voice) ? "" : " silent"}`);
    row.dataset.voice = voice;
    row.style.setProperty("--rc", VOICE_COLORS[voice]);
    const steps = el("div", "dr-steps");
    steps.style.setProperty("--cols", colTemplate());
    const spb = stepsPerBar(), s0 = winStart();
    for (let i = 0; i < winLen(); i++) {
      const step = s0 + i, inBar = step % spb;
      const c = el("div", `dr-cell${Math.floor(inBar / 4) % 2 ? " b2" : ""}${inBar === 0 ? " bar0" : inBar % 4 === 0 ? " beat0" : ""}`);
      c.dataset.step = String(step); c.dataset.voice = voice; c.dataset.col = String(i);
      c.append(el("i"));
      paintCellView(c, hits.get(hitKey(voice, step)));
      cells.set(hitKey(voice, step), c);
      (columns[i] ||= []).push(c);
      if (inBar === 0 && i > 0) steps.append(el("span", "dr-gap"));
      steps.append(c);
    }
    row.append(stripFor(voice), steps);
    // Drop an audio file on the row: a custom one-shot for this voice.
    row.ondragover = (e) => { if ([...(e.dataTransfer?.items || [])].some((it) => it.kind === "file")) { e.preventDefault(); row.classList.add("drop"); } };
    row.ondragleave = (e) => { if (!row.contains(e.relatedTarget)) row.classList.remove("drop"); };
    row.ondrop = (e) => {
      e.preventDefault(); row.classList.remove("drop");
      const f = [...(e.dataTransfer?.files || [])].find((x) => /^audio\//.test(x.type) || /\.(wav|mp3|ogg|flac|aiff?|m4a)$/i.test(x.name));
      if (f) loadSample(voice, f); else ctx.toast("Drop an audio file (.wav, .mp3, .ogg)");
    };
    return row;
  }

  function sculptDrawer(voice) {
    const p = { ...PIECE_DEFAULTS, ...(piece(voice) || {}) };
    const box = el("div", "dr-drawer");
    box.style.setProperty("--rc", VOICE_COLORS[voice]);
    const grid = el("div", "dr-knobs");
    for (const d of SCULPT) {
      const row = el("label", `dr-knob${CENTERED.has(d.k) ? " ctr" : ""}`);
      const inp = el("input"); inp.type = "range"; inp.min = String(d.min); inp.max = String(d.max); inp.step = String(d.step);
      const out = el("output", "", "");
      const show = (v) => {
        const u = d.toUi(v);
        inp.value = String(u);
        const pct = ((u - d.min) / (d.max - d.min)) * 100;
        if (CENTERED.has(d.k)) { const mid = ((0 - d.min) / (d.max - d.min)) * 100; inp.style.setProperty("--a", `${Math.min(mid, pct)}%`); inp.style.setProperty("--b", `${Math.max(mid, pct)}%`); }
        else inp.style.setProperty("--v", `${pct}%`);
        out.textContent = d.fmt(v);
      };
      show(p[d.k]);
      inp.setAttribute("aria-label", `${voiceLabel(voice)} ${d.label}`);
      inp.oninput = () => { const v = d.fromUi(Number(inp.value)); show(v); ctx.edit((x) => writePiece(x, voice, { [d.k]: v })); };
      inp.onchange = () => { ctx.save(); ctx.audition(voice, 112, { piece: piece(voice) }); markSculpted(voice); };
      inp.ondblclick = () => { const v = PIECE_DEFAULTS[d.k]; show(v); ctx.edit((x) => writePiece(x, voice, { [d.k]: v })); ctx.save(); };
      row.append(el("span", "", d.label), inp, out);
      grid.append(row);
    }
    const reset = btn("dr-pill dr-reset", "Reset", () => {
      ctx.edit((x) => writePiece(x, voice, { tune: 0, decay: 1, punch: 0, drive: 0, pan: 0, volume: 1, room: null }));
      ctx.commit(`Reset ${voiceLabel(voice)} sculpt`);
      ctx.audition(voice, 112, { piece: piece(voice) });
      render();
    });
    box.append(grid, reset);
    return box;
  }
  function markSculpted(voice) {
    const p = piece(voice) || {};
    const b = host.querySelector(`.dr-row[data-voice="${voice}"] .dr-sculpt`);
    b?.classList.toggle("is-set", SCULPT.some((d) => p[d.k] != null && p[d.k] !== PIECE_DEFAULTS[d.k]));
  }

  // Paint across rows and steps with one gesture: left adds (or erases when it starts on a lit step), right erases,
  // Roll mode cycles 1x-4x. Each step is touched once per gesture.
  function cellAt(x, y) { const n = document.elementFromPoint(x, y); return n?.closest?.(".dr-cell") || null; }
  function applyPaint(cell) {
    if (!cell || !paint) return;
    const voice = cell.dataset.voice, step = Number(cell.dataset.step), key = hitKey(voice, step);
    if (paint.touched.has(key)) return;
    paint.touched.add(key);
    const cur = hitMap().get(key);
    if (paint.mode === "erase") { if (cur) setHit(voice, step, null); }
    else if (paint.mode === "add") {
      if (!cur) { setHit(voice, step, { vel: step % 4 === 0 ? 112 : 96 }); if (pieceAudible(L(), voice)) ctx.audition(voice, 96, { piece: piece(voice) }); }
    } else if (paint.mode === "roll") {
      const r = cur ? ((cur.ratchet || 1) % 4) + 1 : 2;
      setHit(voice, step, { ratchet: r, vel: cur?.vel || 100 });
    }
    paintCellView(cell, hitMap().get(key));
    if (voice === st.voice) renderLane();
  }
  function bindGrid(grid) {
    grid.oncontextmenu = (e) => { if (e.target.closest(".dr-cell")) e.preventDefault(); };
    grid.onpointerdown = (e) => {
      const cell = e.target.closest(".dr-cell"); if (!cell) return;
      if (L()?.locked) { ctx.toast("Locked - unlock the layer to edit"); return; }
      e.preventDefault();
      const voice = cell.dataset.voice, step = Number(cell.dataset.step);
      select(voice);
      const lit = hitMap().has(hitKey(voice, step));
      paint = { mode: e.button === 2 ? "erase" : st.roll ? "roll" : lit ? "erase" : "add", touched: new Set() };
      try { grid.setPointerCapture(e.pointerId); } catch {}
      applyPaint(cell);
    };
    grid.onpointermove = (e) => { if (paint && paint.mode !== "roll") applyPaint(cellAt(e.clientX, e.clientY)); };
    const end = () => { if (!paint) return; paint = null; ctx.save(); };
    grid.onpointerup = end; grid.onpointercancel = end;
  }

  // ---------- velocity + roll lane (selected voice)
  function renderLane() {
    const lane = host.querySelector(".dr-lane"); if (!lane) return;
    const hits = hitMap();
    lane.querySelector(".dr-lane-name").textContent = voiceLabel(st.voice);
    lane.style.setProperty("--rc", VOICE_COLORS[st.voice]);
    const s0 = winStart();
    velBars.forEach((b, i) => {
      const h = hits.get(hitKey(st.voice, s0 + i));
      b.classList.toggle("on", Boolean(h));
      b.style.setProperty("--vel", h ? (h.vel / 127).toFixed(3) : "0");
      const r = b.nextSibling;
      r.textContent = h && (h.ratchet || 1) > 1 ? `${h.ratchet}x` : "";
      r.classList.toggle("on", Boolean(h && (h.ratchet || 1) > 1));
      r.disabled = !h;
    });
  }
  function laneView() {
    const lane = el("div", "dr-lane");
    const head = el("div", "dr-lane-head");
    const title = el("div", "dr-lane-title");
    title.append(el("span", "dr-dot"), el("span", "dr-lane-name", ""));
    const mode = el("div", "dr-lane-seg");
    const velBtn = btn(!st.roll ? "on" : "", "Velocity", () => { if (!st.roll) return; st.roll = false; render(); }, "Drag bars to shape hit loudness");
    const rollBtn = btn(`dr-roll${st.roll ? " on" : ""}`, "Roll", () => { if (st.roll) return; st.roll = true; render(); }, "Click steps to cycle 2x / 3x / 4x trap rolls");
    velBtn.setAttribute("aria-pressed", String(!st.roll));
    rollBtn.setAttribute("aria-pressed", String(st.roll));
    mode.append(velBtn, rollBtn);
    head.append(title, mode);
    const body = el("div", "dr-vel");
    body.style.setProperty("--cols", colTemplate());
    velBars = [];
    const spb = stepsPerBar(), s0 = winStart();
    for (let i = 0; i < winLen(); i++) {
      const col = el("div", `dr-vcol${Math.floor(((s0 + i) % spb) / 4) % 2 ? " b2" : ""}${(s0 + i) % spb === 0 ? " bar0" : ""}`);
      const bar = el("div", "dr-vbar"); bar.append(el("i"));
      const r = btn("dr-rat", "", () => {
        const step = s0 + i, h = hitMap().get(hitKey(st.voice, step)); if (!h) return;
        if (L()?.locked) { ctx.toast("Locked - unlock the layer to edit"); return; }
        setHit(st.voice, step, { ratchet: ((h.ratchet || 1) % 4) + 1 });
        ctx.save();
        paintCellView(cells.get(hitKey(st.voice, step)), hitMap().get(hitKey(st.voice, step)));
        renderLane();
      });
      col.append(bar, r);
      velBars.push(bar);
      if ((s0 + i) % spb === 0 && i > 0) body.append(el("span", "dr-gap"));
      body.append(col);
    }
    const velFromEvent = (e) => {
      let i = velBars.findIndex((b) => { const r = b.getBoundingClientRect(); return e.clientX < r.right + 1.5; });
      if (i < 0) i = winLen() - 1;
      const bar = velBars[i].getBoundingClientRect();
      const v = clamp(Math.round(((bar.bottom - e.clientY) / bar.height) * 127), 1, 127);
      return { i, v };
    };
    body.onpointerdown = (e) => {
      if (e.target.closest(".dr-rat")) return;
      if (L()?.locked) { ctx.toast("Locked - unlock the layer to edit"); return; }
      e.preventDefault();
      try { body.setPointerCapture(e.pointerId); } catch {}
      velDrag = true;
      setVel(velFromEvent(e));
    };
    body.onpointermove = (e) => { if (velDrag) setVel(velFromEvent(e)); };
    const end = () => { if (!velDrag) return; velDrag = null; ctx.save(); };
    body.onpointerup = end; body.onpointercancel = end;
    lane.append(head, body);
    return lane;
  }
  function setVel({ i, v }) {
    const step = winStart() + i, key = hitKey(st.voice, step);
    if (!hitMap().has(key)) return;
    setHit(st.voice, step, { vel: v });
    paintCellView(cells.get(key), hitMap().get(key));
    renderLane();
  }

  // ---------- quick actions
  function addFill() {
    const spb = stepsPerBar(), end = winStart() + winLen(), turn = st.fillTurn++ % 3;
    const last = end - 4, half = end - 8;
    bulk(`${L().name} fill bar ${Math.floor((end - 1) / spb) + 1}`, (x) => {
      const busy = new Set(["snare", "tom", "clap", "ch", "oh"]);
      const from = turn === 1 ? half : last;
      x.drumHits = x.drumHits.filter((h) => !(h.step >= from && h.step < end && busy.has(h.drum)));
      const add = (step, drum, vel, extra = {}) => { if (step >= 0) x.drumHits.push(cleanHit({ step, drum, vel, ...extra })); };
      if (turn === 0) { [72, 84, 96, 112].forEach((v, i) => add(last + i, "snare", v)); }
      else if (turn === 1) {
        [104, 92].forEach((v, i) => add(half + i * 2, "tom", v));
        add(half + 4, "snare", 100); add(half + 5, "snare", 76); add(half + 6, "tom", 98); add(half + 7, "tom", 90);
        [80, 92, 104, 118].forEach((v, i) => add(last + i, "snare", v));
      } else {
        add(last, "snare", 96); add(last + 1, "ch", 84, { ratchet: 3 }); add(last + 2, "snare", 108); add(last + 3, "ch", 92, { ratchet: 4 });
      }
      const nextBar = end;
      if (nextBar < songBars() * spb && !x.drumHits.some((h) => h.step === nextBar && h.drum === "crash")) add(nextBar, "crash", 108);
      x.drumHits.sort((a, b) => a.step - b.step);
    });
  }
  function humanize() {
    const s0 = winStart(), s1 = s0 + winLen();
    let seed = (s0 + 1) * 9301 + (L().drumHits.length || 1) * 49297;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
    bulk(`${L().name} humanize`, (x) => {
      x.drumHits = x.drumHits.map((h) => {
        if (h.step < s0 || h.step >= s1) return h;
        const onBeat = h.step % 4 === 0;
        const vel = h.vel + Math.round(rnd() * (onBeat ? 8 : 18)) + (onBeat ? 3 : -2);
        const offset = (h.drum === "kick" && onBeat) ? (h.offset || 0) : (h.offset || 0) + rnd() * 0.12;
        return cleanHit({ ...h, vel, offset });
      });
    });
  }
  function copyBar() {
    const spb = stepsPerBar(), a = winStart(), b = a + spb;
    if (b >= songBars() * spb) { ctx.toast("No next bar to copy into"); return; }
    bulk(`${L().name} copy bar ${st.bar + 1} to ${st.bar + 2}`, (x) => {
      const src = x.drumHits.filter((h) => h.step >= a && h.step < b);
      x.drumHits = [...x.drumHits.filter((h) => h.step < b || h.step >= b + spb), ...src.map((h) => ({ ...h, step: h.step + spb }))].sort((p, q) => p.step - q.step);
    });
  }
  function clearView() {
    const s0 = winStart(), s1 = s0 + winLen();
    if (!L().drumHits.some((h) => h.step >= s0 && h.step < s1)) return;
    bulk(`${L().name} clear ${st.bars === 2 ? `bars ${st.bar + 1}-${st.bar + 2}` : `bar ${st.bar + 1}`}`, (x) => { x.drumHits = x.drumHits.filter((h) => h.step < s0 || h.step >= s1); });
  }

  // ---------- render
  function render() {
    if (!st.mounted) return;
    const layer = L();
    if (!layer) { host.replaceChildren(); return; }
    clampWindow();
    cells = new Map(); columns = []; phCol = -1;
    const hits = hitMap();
    const grid = el("div", "dr-grid");
    grid.classList.toggle("is-roll", st.roll);
    grid.classList.toggle("is-locked", Boolean(layer.locked));
    grid.append(beatRuler());
    for (const v of RACK_VOICES) {
      grid.append(gridRow(v, hits));
      if (st.sculpt === v) grid.append(sculptDrawer(v));
    }
    bindGrid(grid);
    const scroll = el("div", "dr-scroll"); scroll.append(grid);
    host.replaceChildren(toolbar(), scroll, laneView());
    renderLane();
    if (lastBeat != null) setPlayheadBeat(lastBeat);
  }

  let lastBeat = null;
  function setPlayheadBeat(beat) {
    lastBeat = beat;
    if (!st.mounted) return;
    const col = Math.floor(beat * 4 + 1e-6) - winStart();
    const next = col >= 0 && col < winLen() ? col : -1;
    if (next === phCol) return;
    for (const c of columns[phCol] || []) c.classList.remove("ph");
    for (const c of columns[next] || []) c.classList.add("ph");
    phCol = next;
  }

  return {
    mount(opts = {}) {
      st.mounted = true;
      if (!menu.isConnected) document.body.append(menu);
      host.classList.add("dr-host");
      if (Number.isFinite(opts.bar)) st.bar = opts.bar;
      if (!st.barsPicked) st.bars = (host.clientWidth || innerWidth) >= 860 ? 2 : 1;
      render();
    },
    render,
    setPlayheadBeat,
    // Jump the view to the bar under a song beat (used when the rack opens while playing).
    showBeat(beat) { st.bar = Math.floor(beat / meterBeats(ctx.song().meter)); clampWindow(); render(); },
    get open() { return st.mounted; },
    destroy() {
      st.mounted = false; clearTimeout(hoverTimer);
      try { menu.hidePopover(); } catch {}
      menu.remove();
      host.replaceChildren();
      host.classList.remove("dr-host");
    },
  };
}
