// Vibe workspace: arrangement of Song IR layers, synchronous multitrack playback (19 instruments + 5 drum
// kits + Demucs studio stems), git-style versions, the studio render, Lego / Repaint audio layers and the master
// WAV export. The chat lives in the app-level Assistant (assistant.js), which drives this through the returned API.
import { sound, SoundEngine, INSTRUMENTS, INSTRUMENT_MAP, INSTRUMENT_CATEGORIES, normalizeInstrument, GUITAR_PROFILES, effectiveLayerFx } from "./sound.js";
import { MasterBus, createChannelStrip, makeImpulse, normalizeBus, normalizeFx } from "./dsp.js";
import { splitStems, ensureStem, loadedStem, encodeWav, download, stemCapabilities, isStandalone } from "./stems.js";
import { api } from "./api.js";
import { fromABC } from "./abc.js";
import { midiBlob } from "./midi.js";
import { prepareHum, transcribeHum } from "./hum.js";
import { DrumMachine, DRUM_KITS, DRUM_KIT_MAP, DRUM_VOICES } from "./drums.js";
import * as drumMod from "./drums.js";
import { createDrumRack, pieceAudible, layerKits } from "./drum_rack_ui.js";
import { buildPluginRackTabs, readFx, rackIsCustom } from "./plugin_rack_ui.js";
import {
  VibeHistory, applyPatch, normalize, createSong, isDrums, isStem, meterBeats, totalBeats, timelineBeats, sectionSpans,
  songIrToAbc, songIrToCaption, songSeconds, keyToKeyscale, patchSummary, keyParts, findSection,
  scoreToLayerNotes, richestVoice, partSections, totalBars, diffSongs,
} from "./song_ir.js";
import { KEY_NAMES } from "./presets.js";
import { STARTERS, buildStarter } from "./starters.js";
import { encodeHarmonicOrbVideo, VIDEO_RATIOS } from "./video.js";
import { createDeconstructController } from "./deconstruct_ui.js";
import { encodeWav16, makeSeamlessLoopPcm, exportAbletonAlsBytes, exportStemsZip } from "./export_pro.js";
import { FX_CHAIN_MAP, applyFxChain as applyChainToLayer, createSpectrumAnalyzer } from "./fx_chains.js";
import { EAR_CANDY_CATALOG, EAR_CANDY_MAP, EAR_CANDY_GROUPS, renderEarCandyPcm, renderEarCandyAudioBuffer, sliceAudioTransients } from "./ear_candy.js";
import { ATMOSPHERE_CORNERS, xyToAtmosphere, computeAtmosphereDsp, stepOrbit, buildContextPreviewNotes, mutateSongScoped } from "./atmosphere.js";
import { parseKey } from "./theory.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const btn = (cls, text, onclick) => { const b = el("button", cls, text); b.type = "button"; if (onclick) b.onclick = onclick; return b; };
const LAYER_VARS = ["--layer-1", "--layer-2", "--layer-3", "--layer-4", "--layer-5", "--layer-6"];
const SR = 48000;
const ICON = {
  play: '<svg class="i-play" viewBox="0 0 20 20" width="14" height="14"><path d="M6 4.2v11.6L15.6 10 6 4.2Z" fill="currentColor"/></svg>',
  stop: '<svg class="i-stop" viewBox="0 0 20 20" width="14" height="14"><rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor"/></svg>',
  lock: '<svg viewBox="0 0 16 16" width="12" height="12"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2" fill="currentColor"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  lockOn: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.6" fill="currentColor"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  lockOff: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 4.6-1.3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  notes: '<svg viewBox="0 0 20 20" width="14" height="14"><path d="M8 14.5V4.8l8-1.6v9.4" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="6" cy="14.6" r="2" fill="currentColor"/><circle cx="14" cy="12.6" r="2" fill="currentColor"/></svg>',
  more: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/><circle cx="12.5" cy="8" r="1.3" fill="currentColor"/></svg>',
  chev: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4.2 6.2 8 10l3.8-3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chevR: '<svg class="vb-exp-arrow" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M6.2 4.2 10 8l-3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  steps: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="2" y="3" width="2.6" height="4" rx=".7" fill="currentColor"/><rect x="6.7" y="3" width="2.6" height="4" rx=".7" fill="currentColor" opacity=".35"/><rect x="11.4" y="3" width="2.6" height="4" rx=".7" fill="currentColor"/><rect x="2" y="9" width="2.6" height="4" rx=".7" fill="currentColor" opacity=".35"/><rect x="6.7" y="9" width="2.6" height="4" rx=".7" fill="currentColor"/><rect x="11.4" y="9" width="2.6" height="4" rx=".7" fill="currentColor" opacity=".35"/></svg>',
  updown: '<svg class="fx-inst-chev" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M4.5 6.2 8 2.8l3.5 3.4M4.5 9.8 8 13.2l3.5-3.4" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  arrowR: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3 8h9.5M8.8 4.2 12.6 8l-3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  fx: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><circle cx="5.5" cy="4.5" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/><circle cx="10.5" cy="8" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/><circle cx="6.5" cy="11.5" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/></svg>',
  headphones: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3z"/><path d="M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>',
  grid: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
  piano: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v10M15 4v10M9 14v6M15 14v6"/></svg>',
  wave: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12v0M7 8v8M11 5v14M15 8v8M19 10v4"/></svg>',
};

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const layerColor = (i) => cssVar(LAYER_VARS[i % LAYER_VARS.length]);
const layerLabel = (l) => (isDrums(l) ? DRUM_KIT_MAP[l.drumKit]?.label : INSTRUMENT_MAP[l.instrument]?.label) || l.instrument;
const titleCase = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
// Upgrade legacy raw lowercase slug names (e.g. "drums", "gtr", "keys") to clear musical labels without touching custom names.
const displayLayerName = (l) => {
  const raw = String(l?.name || "").trim();
  if (!raw) return isDrums(l) ? "Studio Drums" : (layerLabel(l) || "Track");
  if (raw === l.id && /^[a-z0-9_-]+$/.test(raw)) {
    if (isDrums(l)) return raw === "drums" ? "Studio Drums" : raw.split(/[-_]+/).map(titleCase).join(" ");
    if (!isStem(l) && (raw.length <= 4 || raw === l.role)) return layerLabel(l) || titleCase(raw);
    return raw.split(/[-_]+/).map(titleCase).join(" ");
  }
  return raw;
};
const fmt = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

// Studio drum samples decode per context; live playback and every offline render chunk load the kits they use first.
// A drums.js without sample support simply keeps synthesizing (the call is a no-op).
const preloadKits = (ctx, kits) => {
  const f = drumMod.preloadDrumSamples;
  if (typeof f !== "function" || !ctx || !kits?.size) return Promise.resolve();
  try { return Promise.resolve(f(ctx, [...kits])).catch(() => {}); } catch { return Promise.resolve(); }
};
const songKits = (song, audible = null) => {
  const out = new Set();
  for (const l of song?.layers || []) if (isDrums(l) && (!audible || audible(l))) for (const k of layerKits(l)) out.add(k);
  return out;
};
// Per-hit drum options: the piece sculpt (kit swap, tune, decay, punch, drive, pan, volume, room, one-shot) and a roll.
const drumOpts = (layer, ev, stepSec) => ({ piece: layer?.drumPieces?.[ev.drum] || null, ratchet: ev.ratchet || 1, stepSec });

// ---------------------------------------------------------------- playback
class MixEngine {
  constructor(onTick) { this.onTick = onTick; this.playing = false; this.channels = new Map(); this.events = []; this.loop = null; this.ir = null; this.pos = 0; }

  setSong(ir) {
    this.ir = ir;
    const bpb = meterBeats(ir.meter);
    this.events = ir.layers.map((l) => {
      if (isStem(l)) return { id: l.id, stem: true, url: l.stemUrl, offset: l.offsetSec || 0, list: [] };
      const sw = l.swing * 0.125; // beats an off-sixteenth is pushed at full swing
      if (isDrums(l)) return { id: l.id, drum: true, list: l.drumHits.map((h) => ({ beat: Math.max(0, h.step / 4 + (h.step % 2 ? sw : 0) + (Number(h.offset) || 0) / 4), drum: h.drum, vel: h.vel, ratchet: h.ratchet || 1 })).sort((a, b) => a.beat - b.beat) };
      return { id: l.id, drum: false, list: l.notes.map((n) => { const s16 = n.start * 4; const off = Math.abs(s16 - Math.round(s16)) < 1e-6 && Math.round(s16) % 2 ? sw : 0; return { beat: n.start + off, dur: n.dur, pitch: n.pitch, vel: n.vel }; }).sort((a, b) => a.beat - b.beat) };
    });
    this.bpb = bpb;
    if (this.ctx) { this.syncChannels(); preloadKits(this.ctx, songKits(ir)); }
  }

  get length() { return this.ir ? timelineBeats(this.ir) : 0; }
  get spb() { return 60 / (this.ir?.bpm || 90); }
  range() { const L = this.length; return this.loop && this.loop.end <= L + 1e-9 ? this.loop : { start: 0, end: L }; }

  ensure() {
    if (this.ctx) return this.ctx;
    this.ctx = sound.ensure();
    this.drums = new DrumMachine(this.ctx, sound.comp);
    this.syncChannels();
    if (this.ir) preloadKits(this.ctx, songKits(this.ir));
    return this.ctx;
  }

  // Mute, solo, and the Draft / Stems / All switch decide what sounds; the export uses the same rule.
  audible(l) {
    const src = this.ir.mixSource;
    if ((src === "draft" && isStem(l)) || (src === "stem" && !isStem(l))) return false;
    const solo = this.ir.layers.some((x) => x.solo && (src === "all" || (src === "stem") === isStem(x)));
    return !l.muted && (!solo || l.solo);
  }

  syncChannels() {
    const ctx = this.ctx; if (!ctx || !this.ir) return;
    const live = new Set();
    for (const l of this.ir.layers) {
      live.add(l.id);
      let ch = this.channels.get(l.id);
      const drum = isDrums(l), stem = isStem(l);
      if (ch && (ch.drum !== drum || ch.stem !== stem || (drum && ch.kit !== l.drumKit) || (ch.strip && (ch.instrument !== l.instrument || ch.bpm !== this.ir.bpm)))) { this.dropChannel(ch); ch = null; }
      if (!ch) {
        if (drum) { const dc = this.drums.channel(l.drumKit, 0); ch = { drum: true, stem: false, kit: l.drumKit, dc, gain: dc.input }; }
        else if (stem) { const g = ctx.createGain(); g.gain.value = 0; g.connect(sound.comp); ch = { drum: false, stem, gain: g }; }
        else {
          // Note layers play through their own mix strip (guitar amp/cab rig, pan, drive, stereo BBD chorus,
          // tempo-synced tape echo, tone, reverb send) into the master bus; bass/pads enter via sidechain.
          const g = ctx.createGain(); g.gain.value = 0;
          const strip = sound.layerChannel(l.instrument, l.fx, { bpm: this.ir.bpm });
          g.connect(strip.input);
          ch = { drum: false, stem: false, gain: g, strip, bpm: this.ir.bpm };
        }
        this.channels.set(l.id, ch);
      }
      ch.instrument = l.instrument;
      ch.strip?.setFx(l.fx);
      const target = this.audible(l) ? l.volume * (drum ? 1 : 1.1) : 0;
      ch.gain.gain.setTargetAtTime(target, ctx.currentTime, 0.015);
    }
    for (const [id, ch] of this.channels) if (!live.has(id)) { this.dropChannel(ch); this.channels.delete(id); }
  }

  dropChannel(ch) {
    const t = this.ctx.currentTime;
    ch.gain.gain.setTargetAtTime(0, t, 0.01);
    setTimeout(() => { if (ch.drum) this.drums.disconnect(ch.dc); else { try { ch.gain.disconnect(); } catch {} ch.strip?.disconnect(); } }, 120);
  }

  play(fromBeat = this.pos) {
    const ctx = this.ensure();
    sound.resume();
    sound.preload().catch(() => {});
    preloadKits(ctx, songKits(this.ir, (l) => this.audible(l)));
    if (!this.length) return;
    const r = this.range();
    if (fromBeat < r.start || fromBeat >= r.end) fromBeat = r.start;
    this.syncChannels();
    this.from = fromBeat;
    this.tStart = ctx.currentTime + 0.08;
    this.cursor = 0; // unwrapped beats elapsed since tStart already scheduled
    this.stemPass = -1; this.sources = [];
    this.playing = true;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.schedule(), 25);
    this.schedule();
    const frame = () => { if (!this.playing) return; this.pos = this.beatAt(this.ctx.currentTime); this.onTick(this.pos); this.raf = requestAnimationFrame(frame); };
    this.raf = requestAnimationFrame(frame);
  }

  // Wrapped song beat for an unwrapped beat count since tStart.
  wrap(u) {
    const r = this.range(), L = r.end - r.start;
    const first = r.end - this.from;
    if (u < first) return this.from + u;
    return r.start + ((u - first) % L);
  }
  beatAt(time) { return this.wrap(Math.max(0, (time - this.tStart) / this.spb)); }

  schedule() {
    if (!this.playing) return;
    const ctx = this.ctx, spb = this.spb, r = this.range(), L = r.end - r.start;
    if (L <= 0) return;
    const horizon = (ctx.currentTime + 0.16 - this.tStart) / spb;
    while (this.cursor < horizon) {
      // Stems are one buffer source per pass through the range, started at the pass's first beat.
      const first = r.end - this.from;
      const pass = this.cursor < first ? 0 : 1 + Math.floor((this.cursor - first) / L + 1e-9);
      if (pass !== this.stemPass) {
        this.stemPass = pass;
        const passStart = pass === 0 ? this.from : r.start;
        this.startStems(passStart, r.end, this.tStart + (pass === 0 ? 0 : first + (pass - 1) * L) * spb);
      }
      const w0 = this.wrap(this.cursor);
      const segEnd = r.end;
      const span = Math.min(horizon - this.cursor, segEnd - w0);
      const w1 = w0 + span;
      const base = this.tStart + (this.cursor - w0) * spb; // time of wrapped beat 0 in this pass
      for (const ev of this.events) this.fire(ev, w0, w1, base);
      this.cursor += span;
      if (span <= 1e-9) this.cursor += 1e-6;
    }
  }

  startStems(fromBeat, toBeat, when) {
    const ctx = this.ctx, spb = this.spb;
    for (const track of this.events) {
      if (!track.stem) continue;
      const ch = this.channels.get(track.id), buf = loadedStem(track.url)?.buffer;
      if (!ch || !buf) continue;
      // Song time [from, to] maps to buffer time minus the layer's offset (a Lego layer may start at 0:30).
      const late = Math.max(0, ctx.currentTime - when), o = track.offset || 0;
      let songFrom = fromBeat * spb + late, startAt = when + late;
      const songTo = toBeat * spb;
      if (songFrom < o) { startAt += o - songFrom; songFrom = o; }
      const bufOff = songFrom - o, dur = Math.min(songTo - songFrom, buf.duration - bufOff);
      if (bufOff >= buf.duration || dur <= 0.01) continue;
      const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ch.gain);
      src.start(startAt, bufOff, dur);
      this.sources.push(src);
      src.onended = () => { this.sources = this.sources.filter((x) => x !== src); };
    }
  }

  fire(track, w0, w1, base) {
    if (track.stem) return;
    const ch = this.channels.get(track.id); if (!ch) return;
    const layer = this.ir.layers.find((l) => l.id === track.id);
    if (!layer || !this.audible(layer)) return;
    const spb = this.spb, list = track.list;
    let lo = 0, hi = list.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].beat < w0 - 1e-9) lo = m + 1; else hi = m; }
    for (let i = lo; i < list.length && list[i].beat < w1 - 1e-9; i++) {
      const ev = list[i], when = base + ev.beat * spb;
      if (when < this.ctx.currentTime - 0.01) continue;
      if (track.drum) {
        if (!pieceAudible(layer, ev.drum)) continue;
        this.drums.trigger(ch.dc, ev.drum, when, ev.vel, drumOpts(layer, ev, spb / 4));
      } else {
        const end = Math.min(ev.beat + ev.dur, this.range().end);
        const eff = effectiveLayerFx(layer.instrument, layer.fx);
        sound.note(ev.pitch, when, Math.max(0.05, (end - ev.beat) * spb * 0.98), ev.vel / 127, layer.instrument, ch.gain, { sustain: eff.sustain, synth: layer.synth || null });
      }
    }
  }

  stop() {
    if (!this.playing) return;
    this.playing = false;
    clearInterval(this.timer); cancelAnimationFrame(this.raf);
    for (const src of this.sources || []) { try { src.stop(this.ctx.currentTime + 0.05); } catch {} }
    this.sources = [];
    for (const ch of this.channels.values()) this.dropChannel(ch);
    this.channels = new Map();
    this.syncChannels();
    this.onTick(this.pos);
  }

  seek(beat) { const was = this.playing; if (was) this.stop(); this.pos = Math.max(0, Math.min(beat, this.length)); this.onTick(this.pos); if (was) this.play(this.pos); }
  toggle() { if (this.playing) this.stop(); else this.play(); }
}

// ---------------------------------------------------------------- workspace
export function createVibe(hooks) {
  const history = new VibeHistory();
  let ir = history.working;
  let pendingRollEdit = null;
  let rack = null, rackLayerId = null, pendingDrumEdit = null; // Drum Rack (see openDrumRack)
  let stemJob = null;     // { text } while a split or stem download runs
  let caps = { stems: false };
  const jobs = new Map(); // Studio Lego / Repaint jobs in flight: id -> { id, task, branch, startedAt, status, meta }
  const pendingLanes = new Map(); // key -> { name, sub, kind: "notes"|"audio", branch }
  const freshIds = new Set();     // newly landed layer ids that animate in once
  let exporting = false;
  let loopId = null;
  const engine = new MixEngine((beat) => { drawPlayhead(beat); if (!analyser && engine.playing) ensureAnalyser(); });
  engine.setSong(ir);
  // A/B: while comparing, `ir` is the version before this one and `ab.head` the real song. Playback never stops;
  // any edit returns to the head first, so nothing is ever written on top of the old version.
  let ab = null;
  let energyLive = null;  // { id, energy } while an Energy Curve handle is dragged
  let busLive = null;     // the master bus while a DSP slider is dragged
  let dec = null;         // Deconstruct controller (drop a track, get stems + MIDI + X-Ray as a new project)
  // Focus Selection: the layer and/or section the Producer is scoped to ({ layerId, layerName, sectionId, sectionName }).
  let focus = null;
  let atmoLive = null;    // the master bus while the Atmosphere pad is dragged or orbiting
  let analyser = null, spectrum = null; // passive master-bus tap for the live spectrum strip

  const root = document.querySelector('.view[data-view="vibe"]');
  const lanes = $("vb-lanes"), ruler = $("vb-ruler"), playhead = $("vb-playhead");

  // ---------- state changes
  function setWorking(next, { commit = null, quiet = false } = {}) {
    ab = null;
    ir = normalize(next);
    let c = null;
    if (commit) c = history.commit(ir, commit);
    else { history.working = ir; history.save(); }
    engine.setSong(ir);
    sound.setBus(ir.bus);
    if (loopId && !sectionSpans(ir).some((x) => x.id === loopId)) loopId = null;
    pruneFocus();
    applyLoop();
    if (!quiet) render();
    if (commit) hooks.syncUrl();
    hooks.onSongChange?.();
    return c;
  }

  // Any-to-any version compare: while comparing, `ab` holds both the live head (`ab.head`) and the compared version
  // (`ab.otherIr`). Flipping `ab.side` ("other" | "head") swaps what plays live without stopping transport.
  function leaveAb() {
    if (!ab) return false;
    ir = ab.head; ab = null;
    engine.setSong(ir); sound.setBus(ir.bus); applyLoop();
    return true;
  }
  const beforeCommit = () => { const c = history.commitOf(history.version); return c?.parent ? history.commitOf(c.parent) : null; };
  function startCompare(otherV) {
    const target = history.commitOf(otherV);
    if (!target || otherV === history.version) return false;
    const baseIr = ab ? ab.head : ir;
    const baseV = history.version || "Now";
    const otherIr = normalize(structuredClone(target.ir));
    const diff = diffSongs(otherIr, baseIr);
    ab = { head: baseIr, baseV, otherV, otherIr, side: "other", diff };
    ir = otherIr;
    engine.setSong(ir); sound.setBus(ir.bus); applyLoop();
    render();
    return true;
  }
  function toggleAb(side = null) {
    if (!ab) {
      const p = beforeCommit();
      if (!p) return false;
      return startCompare(p.v);
    }
    const want = side || (ab.side === "other" ? "head" : "other");
    ab.side = want === "head" ? "head" : "other";
    ir = ab.side === "head" ? ab.head : ab.otherIr;
    engine.setSong(ir); sound.setBus(ir.bus); applyLoop();
    render();
    return true;
  }
  function relTime(at) {
    if (!at) return "";
    const sec = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (sec < 45) return "Just now";
    if (sec < 3600) return `${Math.round(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.round(sec / 3600)}h ago`;
    if (sec < 172800) return "Yesterday";
    return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function editLayer(id, fn, commitMessage = null) {
    leaveAb();
    const next = structuredClone(ir);
    const l = next.layers.find((x) => x.id === id); if (!l) return;
    fn(l, next);
    setWorking(next, { commit: commitMessage });
  }

  // ---------- render
  function render() {
    if (!busLive && !atmoLive) sound.setBus(ir.bus);
    renderTransport(); renderRuler(); renderLanes(); renderVibe(); renderAb(); renderDsp(); drawPlayhead(engine.pos);
    syncDrumRack();
    syncOrbit();
  }

  function renderTransport() {
    $("vb-bpm").value = String(ir.bpm);
    const keySel = $("vb-key");
    const ks = keyToKeyscale(ir.key);
    if (![...keySel.options].some((o) => o.value === ks)) keySel.append(new Option(ks.replace(/ (\w)/, (m, c) => ` ${c.toUpperCase()}`), ks));
    keySel.value = ks;
    $("vb-play").classList.toggle("on", engine.playing);
    hooks.onTransport?.(engine.playing);
    $("vb-play").lastChild.textContent = engine.playing ? "Stop" : "Play";
    const hasAudio = ir.layers.length > 0;
    const rew = $("vb-rew"), tm = $("vb-time");
    if (rew) rew.hidden = !hasAudio;
    if (tm) {
      tm.hidden = !hasAudio;
      if (hasAudio && !engine.playing && !(engine.beat > 0)) tm.textContent = "0:00";
    }
    const ver = $("vb-ver");
    if (ver) { ver.dataset.tip = "Song settings"; ver.title = ""; }
    renderRenderStatus();
    hooks.onProjectsChange?.();
  }

  // ---------- Version History popover (#ver-btn -> #ver-pop): human timeline, 1-click listen & any-to-any Compare
  const verPop = $("ver-pop");
  const verPopList = $("ver-pop-list");
  function openVersionPop() {
    const commits = [...history.log()].reverse();
    if (!commits.length) return;
    verPopList.replaceChildren();
    for (let i = 0; i < commits.length; i++) {
      const c = commits[i];
      const prev = commits[i + 1] || null;
      const isCur = c.v === history.version;
      const isCmp = ab?.otherV === c.v;
      const row = el("div", `ver-row${isCur ? " current" : ""}${isCmp ? " comparing" : ""}`);
      row.tabIndex = 0;
      const diffTxt = prev ? diffSongs(prev.ir, c.ir).summary : `${c.ir.layers?.length || 0} layers · ${c.ir.bpm} BPM`;
      const metaParts = [relTime(c.at), diffTxt].filter(Boolean).join(" · ");
      const info = el("div", "ver-info");
      info.append(el("span", "ver-msg", c.message || "Update"), el("span", "ver-sub", metaParts));
      row.append(el("span", "ver-num", c.v), info);
      if (isCur) {
        row.append(el("span", "ver-now", "Now"));
      } else {
        const cmp = btn("ver-cmp", isCmp ? "Comparing" : "Compare", (e) => {
          e.stopPropagation();
          verPop.hidePopover();
          if (isCmp) { leaveAb(); render(); }
          else startCompare(c.v);
        });
        row.append(cmp);
      }
      row.onclick = () => {
        verPop.hidePopover();
        if (isCur) { if (leaveAb()) render(); return; }
        checkout(history.branch, c.v);
        hooks.toast(`Switched to ${c.v} - ${c.message || "Update"}`);
      };
      verPopList.append(row);
    }
    verPop.showPopover();
    const a = $("ver-btn").getBoundingClientRect();
    verPop.style.left = `${Math.max(12, Math.min(a.left, innerWidth - verPop.offsetWidth - 12))}px`;
    verPop.style.top = `${a.bottom + 6}px`;
  }

  // ---------- Song settings popover (#vb-ver): BPM, Key, Stems/Mix (if studio audio), Legacy UI - zero git jargon
  const verMenu = $("vb-vermenu");
  const verBody = $("vb-vermenu-body");
  function openVersionMenu() {
    verBody.replaceChildren();
    const section = (label) => verBody.append(el("div", "vb-menu-cat", label));
    const r = renderOf();
    if (r?.status === "complete") {
      section("Studio track");
      const play = menuItem(`Play studio track · ${fmt(r.seconds)}`, false, () => { verMenu.hidePopover(); hooks.playTrack(r.id); });
      verBody.append(play);
      if (caps.stems && ir.stemSet?.sessionId !== r.id && !stemJob) verBody.append(menuItem("Split into stems", false, () => { verMenu.hidePopover(); openStems(r.id, { title: r.title }); }));
    }
    const extra = (ir.stemSet?.stems || []).filter((st) => !ir.layers.some((l) => isStem(l) && l.stemUrl === st.url));
    if (extra.length && !stemJob) {
      section("More stems");
      const row = el("div", "vb-menu-row");
      for (const st of extra) {
        const b = btn("vb-stem-chip", `+ ${titleCase(st.name)}`, () => { verMenu.hidePopover(); mountStems(ir.stemSet, [st.name], `Add ${titleCase(st.name)} stem`); });
        b.title = st.active ? "Load this stem" : `Nearly silent (${st.peakDb ?? "?"} dB peak) - load anyway`;
        row.append(b);
      }
      verBody.append(row);
    }
    if (ir.layers.some(isStem) && ir.layers.some((l) => !isStem(l))) {
      section("What plays");
      const seg = el("div", "seg seg-inline vb-source");
      for (const [v, label] of [["draft", "Draft"], ["stem", "Studio"], ["all", "All"]]) {
        const b = btn("", label, () => { leaveAb(); setWorking({ ...ir, mixSource: v }, { quiet: true }); render(); for (const x of seg.children) x.setAttribute("aria-pressed", String(x === b)); });
        b.setAttribute("aria-pressed", String(ir.mixSource === v)); seg.append(b);
      }
      verBody.append(seg);
    }
    const row = el("div", "vb-menu-row vb-menu-foot");
    const dup = btn("btn", "Save copy", () => { verMenu.hidePopover(); duplicateProject(history.branch); });
    dup.disabled = !ir.layers.length;
    const legacy = el("a", "vb-legacy-link", "Legacy UI");
    legacy.href = "/legacy";
    row.append(dup, legacy);
    verBody.append(row);
    verMenu.showPopover();
    const a = $("vb-ver").getBoundingClientRect();
    verMenu.style.left = `${Math.max(12, Math.min(a.right - verMenu.offsetWidth, innerWidth - verMenu.offsetWidth - 12))}px`;
    verMenu.style.top = `${a.bottom + 6}px`;
  }
  function forkBranch() { return duplicateProject(history.branch); }
  function openProject(id) {
    leaveAb();
    engine.stop(); engine.pos = 0; loopId = null; engine.loop = null;
    history.checkout(id, null);
    ir = history.working; engine.setSong(ir);
    render(); hooks.syncUrl(); hooks.onProjectSwitch?.(history.branch);
    return history.branchLabel(history.branch);
  }
  function renameProject(id, title) {
    const ok = history.renameProject(id, title);
    if (!ok) return false;
    if (id === history.branch) {
      if (ab) ab.head.title = title;
      ir.title = title;
      render();
    } else {
      hooks.onProjectsChange?.();
    }
    return true;
  }
  function duplicateProject(id, { fromV = null, title = null } = {}) {
    leaveAb();
    engine.stop(); engine.pos = 0; loopId = null; engine.loop = null;
    const newId = history.duplicateProject(id, { fromV, title });
    if (!newId) return null;
    ir = history.working; engine.setSong(ir);
    render(); hooks.syncUrl(); hooks.onProjectSwitch?.(newId);
    hooks.toast(`Saved "${ir.title}" to your songs`);
    return newId;
  }
  function deleteProject(id) {
    leaveAb();
    const wasActive = id === history.branch;
    const name = history.branchLabel(id);
    if (wasActive) { engine.stop(); engine.pos = 0; loopId = null; engine.loop = null; }
    history.deleteProject(id);
    ir = history.working; engine.setSong(ir);
    render(); hooks.syncUrl();
    if (wasActive) hooks.onProjectSwitch?.(history.branch);
    hooks.toast(`Deleted "${name}"`);
    return true;
  }
  function restoreVersion(v) {
    leaveAb();
    const c = history.restoreVersion(v);
    if (!c) return null;
    ir = history.working; engine.setSong(ir); sound.setBus(ir.bus); applyLoop();
    render(); hooks.syncUrl(); hooks.onSongChange?.();
    hooks.toast(`Restored ${v} as ${c.v}`);
    return c;
  }
  function findProject(ref) {
    const q = String(ref || "").trim().toLowerCase();
    if (!q) return null;
    const list = history.projects();
    return list.find((p) => p.id.toLowerCase() === q)
      || list.find((p) => p.title.toLowerCase() === q)
      || list.find((p) => p.title.toLowerCase().includes(q));
  }
  // Start by hand: the first unlocked melodic layer, or a new empty Piano layer, opens in the Piano Roll.
  function drawNotes() {
    leaveAb();
    let l = ir.layers.find((x) => !isStem(x) && !isDrums(x) && !x.locked);
    if (!l) {
      const next = structuredClone(ir);
      const taken = new Set(next.layers.map((x) => x.id));
      l = { id: slugId("Piano", taken), name: "Piano", role: "melody", instrument: "piano", locked: false, volume: 0.85, notes: [], promptPhrase: "expressive acoustic grand piano" };
      next.layers.push(l);
      setWorking(next, { commit: "Add Piano layer" });
      l = ir.layers.find((x) => x.id === l.id);
    }
    hooks.openLayerInRoll(structuredClone(l), structuredClone(ir));
  }

  // A clean canvas: always opens a fresh saved song in the left sidebar without wiping prior songs.
  function startCanvas(title) {
    leaveAb();
    engine.stop(); engine.pos = 0; loopId = null; engine.loop = null;
    if (ir.layers.length || history.version) history.newBranch(String(title || "Untitled Song").slice(0, 48));
    else if (title) history.renameProject(history.branch, String(title).slice(0, 48));
    ir = history.working; engine.setSong(ir); render(); hooks.syncUrl(); hooks.onProjectSwitch?.(history.branch);
  }

  // A finished Deconstruct always lands in a project of its own, like New Project in the sidebar: the song open now
  // is never touched (an untouched blank song is reused instead of leaving an empty one behind).
  async function openDeconstructed(song, message) {
    leaveAb();
    engine.stop(); engine.pos = 0; loopId = null; engine.loop = null;
    if (ir.layers.length || history.version) history.newBranch(String(song.title || "Deconstructed Track").slice(0, 48));
    setWorking({ ...song, id: `song-${Date.now().toString(36)}` }, { commit: message || `Deconstructed ${song.title}` });
    hooks.showTracks?.();
    hooks.syncUrl(); hooks.onProjectSwitch?.(history.branch);
    ensureLoaded();
    return history.branch;
  }
  function patchXray(fields, message = null) {
    leaveAb();
    if (!ir.xray) return false;
    setWorking({ ...ir, xray: { ...ir.xray, ...fields } }, { commit: message });
    return true;
  }

  function newProject() {
    leaveAb();
    if (ir.layers.length && !confirm("Start a new project? The current one and its versions are cleared.")) return;
    engine.stop(); history.reset(); ir = history.working; loopId = null; engine.loop = null; engine.pos = 0; engine.setSong(ir);
    render(); hooks.syncUrl();
  }
  function renderOf() {
    const r = history.commitOf(history.version)?.renders?.[0]; if (!r) return null;
    const item = hooks.trackItem(r.id);
    return { ...r, status: item?.status || r.status, seconds: item?.seconds || r.seconds || 0, title: item?.title || r.title };
  }

  function activePending() {
    const out = [];
    for (const [key, p] of pendingLanes) if (!p.branch || p.branch === history.branch) out.push({ key, ...p });
    for (const j of jobs.values()) {
      if (j.branch !== history.branch || (j.task !== "lego" && j.task !== "cover")) continue;
      out.push({ key: `job:${j.id}`, name: j.task === "cover" ? "Cover" : titleCase(j.meta?.role || "Audio Layer"), sub: `${jobText(j)}`, kind: "audio" });
    }
    return out;
  }

  function renderRuler() {
    ruler.replaceChildren();
    ruler.hidden = !ir.layers.length && !activePending().length;
    if (ruler.hidden) return;
    const head = el("div", "vb-ruler-head");
    ruler.append(head);
    const track = el("div", "vb-ruler-track");
    const spans = sectionSpans(ir), L = totalBeats(ir);
    for (const s of spans) {
      const b = btn("vb-sec");
      b.style.flex = `${s.end - s.start} 0 0`;
      b.append(el("span", "vb-sec-name", s.name), el("span", "vb-sec-bar", String(s.startBar + 1)));
      b.setAttribute("aria-pressed", String(loopId === s.id));
      b.dataset.tip = loopId === s.id ? "Loop off" : `Loop ${s.name}`;
      b.onclick = () => { loopId = loopId === s.id ? null : s.id; applyLoop(); engine.seek(loopId ? s.start : engine.pos); renderRuler(); };
      track.append(b);
    }
    const tail = timelineBeats(ir) - L;
    if (tail > 0.01) { const f = el("div", "vb-sec-tail"); f.style.flex = `${tail} 0 0`; track.append(f); }
    ruler.append(track);
  }

  function applyLoop() {
    const s = sectionSpans(ir).find((x) => x.id === loopId);
    engine.loop = s ? { start: s.start, end: s.end } : null;
  }

  function pendingLaneFor(item, i) {
    const lane = el("div", `vb-lane pending ${item.kind === "audio" ? "is-audio" : "is-notes"}`);
    lane.dataset.pending = item.key;
    lane.style.setProperty("--lc", `var(${LAYER_VARS[i % LAYER_VARS.length]})`);
    const head = el("div", "vb-lane-head");
    const top = el("div", "vb-lane-row");
    top.append(el("span", "vb-lane-name", item.name));
    const bottom = el("div", "vb-lane-row vb-pending-sub");
    bottom.append(el("span", "vb-pending-dot"), el("span", "vb-pending-text", item.sub || "Generating..."));
    head.append(top, bottom);

    const track = el("div", "vb-pending-clips");
    const spans = sectionSpans(ir);
    const list = spans.length ? spans : [{ bars: 8, start: 0, end: 32 }];
    const L = Math.max(1, timelineBeats(ir));
    list.forEach((s, si) => {
      const clip = el("div", "vb-pending-clip");
      clip.style.flex = `${Math.max(1, s.end - s.start)} 0 0`;
      clip.style.setProperty("--d", `${(si * 0.14).toFixed(2)}s`);
      const ghost = el("div", "vb-pending-ghost");
      if (item.kind === "audio") {
        const bars = [34, 62, 48, 76, 40, 84, 54, 68, 42, 74, 50, 60];
        bars.forEach((pct, bi) => {
          const b = el("i"); b.style.height = `${pct}%`; b.style.setProperty("--i", String(bi));
          ghost.append(b);
        });
      } else {
        const notes = [[12, 22, 16], [38, 34, 18], [60, 18, 22], [80, 44, 12], [22, 56, 20], [50, 48, 16]];
        notes.forEach(([x, y, w], ni) => {
          const n = el("i");
          n.style.left = `${x}%`; n.style.top = `${y}%`; n.style.width = `${w}%`;
          n.style.setProperty("--i", String(ni));
          ghost.append(n);
        });
      }
      clip.append(ghost);
      track.append(clip);
    });
    const tail = L - totalBeats(ir);
    if (tail > 0.01 && spans.length) {
      const pad = el("div", "vb-pending-tail"); pad.style.flex = `${tail} 0 0`; track.append(pad);
    }
    lane.append(head, track);
    return lane;
  }

  function renderLanes() {
    const pending = activePending();
    lanes.replaceChildren();
    if (!ir.layers.length && !pending.length) {
      const empty = el("div", "vb-empty");
      const acts = el("div", "vb-empty-acts");
      acts.append(btn("btn", "Draw notes", () => drawNotes()));
      if (!isStandalone(caps)) acts.append(btn("btn", "Hum a melody", () => hooks.startHum?.()), btn("btn", "Upload audio", () => hooks.pickAudio?.()));
      empty.append(el("b", "", "Start a track"), el("span", "", "Describe a track in the assistant, or start directly"), acts);
      lanes.append(empty);
      playhead.hidden = true;
      return;
    }
    playhead.hidden = !ir.layers.length;
    ir.layers.forEach((l, i) => {
      const node = laneFor(l, i);
      if (freshIds.has(l.id)) node.classList.add("entering");
      lanes.append(node);
    });
    freshIds.clear();
    pending.forEach((p, idx) => lanes.append(pendingLaneFor(p, ir.layers.length + idx)));
    if (ir.layers.length) requestAnimationFrame(drawClips);
  }

  function laneFor(l, i) {
    const lane = el("div", "vb-lane"); lane.dataset.id = l.id;
    lane.style.setProperty("--lc", `var(${LAYER_VARS[i % LAYER_VARS.length]})`);
    lane.classList.toggle("muted", !engine.ir || !engine.audible(l));
    const head = el("div", "vb-lane-head");
    const top = el("div", "vb-lane-row");
    const name = el("span", "vb-lane-name", l.name); name.title = l.promptPhrase || l.name;
    // Studio audio says what kind it is on the second row (a note layer shows its instrument there instead).
    if (l.kind === "repaint" && l.region) name.textContent = `${fmt(l.region.start)}-${fmt(l.region.end)}`;
    const badge = null;
    const tog = (label, key, tip) => {
      const b = btn(`vb-tog ${key}`, ""); b.setAttribute("aria-pressed", String(Boolean(l[key]))); b.title = tip; b.setAttribute("aria-label", tip);
      if (key === "locked") b.innerHTML = ICON.lock; else b.textContent = label;
      b.onclick = () => editLayer(l.id, (x) => { x[key] = !x[key]; });
      return b;
    };
    const ms = el("div", "vb-ms");
    ms.append(tog("M", "muted", "Mute"), tog("S", "solo", "Solo"));
    const more = btn("vb-more", ""); more.innerHTML = ICON.more; more.title = "Layer actions"; more.setAttribute("aria-label", `${l.name} actions`); more.setAttribute("aria-haspopup", "menu");
    more.onclick = (e) => openLayerMenu(l, e.currentTarget);
    top.append(name, el("span", "grow"), ms, tog("L", "locked", l.locked ? "Unlock" : "Lock - the producer keeps it"), more);
    const bottom = el("div", "vb-lane-row");
    const pill = btn("vb-pill", "");
    pill.append(el("span", "", layerLabel(l)));
    pill.insertAdjacentHTML("beforeend", ICON.chev);
    pill.onclick = (e) => openSoundMenu(l, e.currentTarget);
    if (isStem(l)) pill.hidden = true;
    const vol = el("input", "vb-vol"); vol.type = "range"; vol.min = "0"; vol.max = "1"; vol.step = "0.01"; vol.value = String(l.volume);
    vol.style.setProperty("--v", `${Math.round(l.volume * 100)}%`);
    vol.setAttribute("aria-label", `${l.name} volume`);
    vol.oninput = () => { leaveAb(); const v = Number(vol.value); vol.style.setProperty("--v", `${Math.round(v * 100)}%`); const layer = ir.layers.find((x) => x.id === l.id); if (!layer) return; layer.volume = v; engine.setSong(ir); };
    vol.onchange = () => setWorking(ir, { quiet: true });
    bottom.append(...[badge, pill, vol].filter(Boolean));
    if (isStem(l) && l.flacUrl) {
      const a = el("a", "vb-mini", "FLAC"); a.href = l.flacUrl; a.download = `${l.name}.flac`; a.title = "Download FLAC";
      bottom.append(a);
    }
    if (isStem(l) && (l.kind === "repaint" || l.kind === "cover") && caps.stems) bottom.append(btn("vb-mini", "Stems", () => resplit(l)));
    if (isDrums(l)) {
      const fxBtn = btn("icon-btn vb-fx-btn", ""); fxBtn.innerHTML = ICON.fx; fxBtn.title = "Kit & Drum Rack"; fxBtn.setAttribute("aria-label", `${l.name} kit and drum rack`);
      fxBtn.onclick = (e) => openFxPopover(l.id, e.currentTarget);
      const steps = btn("icon-btn vb-inspect", ""); steps.innerHTML = ICON.steps; steps.title = "Drum Rack"; steps.setAttribute("aria-label", `Open ${l.name} in the Drum Rack`);
      steps.onclick = () => openDrumRack(l.id);
      bottom.append(fxBtn, steps);
    }
    if (!isDrums(l) && !isStem(l)) {
      const fxBtn = btn(`icon-btn vb-fx-btn${hasCustomFx(l) ? " has-fx" : ""}`, "");
      fxBtn.innerHTML = ICON.fx; fxBtn.title = "Tone & FX"; fxBtn.setAttribute("aria-label", `${l.name} tone and effects`);
      fxBtn.onclick = (e) => openFxPopover(l.id, e.currentTarget);
      const ins = btn("icon-btn vb-inspect", ""); ins.innerHTML = ICON.notes; ins.title = "Inspect Notes"; ins.setAttribute("aria-label", "Inspect Notes");
      ins.onclick = () => hooks.openLayerInRoll(structuredClone(l), structuredClone(ir));
      bottom.append(fxBtn, ins);
    }
    head.append(top, bottom);
    const clip = el("canvas", "vb-clip");
    clip.onpointerdown = (e) => { const b = clip.getBoundingClientRect(); engine.seek(((e.clientX - b.left) / b.width) * timelineBeats(ir)); };
    if (isDrums(l)) clip.ondblclick = () => openDrumRack(l.id);
    else if (!isStem(l)) clip.ondblclick = () => hooks.openLayerInRoll(structuredClone(l), structuredClone(ir));
    lane.append(head, clip);
    return lane;
  }

  function drawClips() {
    const L = timelineBeats(ir) || 1, spans = sectionSpans(ir), bpb = meterBeats(ir.meter);
    const line = cssVar("--line-soft");
    const dark = document.documentElement.dataset.theme === "dark";
    for (const lane of lanes.querySelectorAll(".vb-lane")) {
      const l = ir.layers.find((x) => x.id === lane.dataset.id); if (!l) continue;
      const c = lane.querySelector("canvas"), dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
      if (!w || !h) continue;
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
      const color = layerColor(ir.layers.indexOf(l));
      const audible = engine.audible(l);
      const px = (b) => (b / L) * w;
      x.fillStyle = line;
      for (const s of spans) if (s.start > 0) x.fillRect(Math.round(px(s.start)), 0, 1, h);
      if (isStem(l)) { drawStem(x, l, color, w, h, L, dark, audible); continue; }

      // Compute shared pitch/drum row mapping across the whole lane so melodies stay visually coherent across sections.
      let lo = 127, hi = 0, range = 12, pad = 0, drumRows = [];
      if (isDrums(l)) {
        drumRows = DRUM_VOICES.filter((d) => l.drumHits.some((hh) => hh.drum === d));
      } else if (l.notes.length) {
        for (const n of l.notes) { lo = Math.min(lo, n.pitch); hi = Math.max(hi, n.pitch); }
        range = Math.max(12, hi - lo + 1);
        pad = (range - (hi - lo + 1)) / 2;
      }

      const y0 = 6, ch = h - 12, r = 6;
      const innerTop = y0 + 9, innerH = Math.max(10, ch - 16);

      for (const s of spans) {
        const has = isDrums(l)
          ? l.drumHits.some((hh) => hh.step / 4 >= s.start && hh.step / 4 < s.end)
          : l.notes.some((n) => n.start < s.end && n.start + n.dur > s.start);
        if (!has) continue;
        const x0 = Math.round(px(s.start)) + 2, x1 = Math.round(px(s.end)) - 2, cw = x1 - x0;
        if (cw < 4) continue;

        // Clip region body, top accent strip, subtle bar grid, and clipped rounded notes.
        x.save();
        roundRect(x, x0, y0, cw, ch, r);
        x.clip();

        x.fillStyle = color;
        x.globalAlpha = audible ? (dark ? 0.13 : 0.08) : (dark ? 0.06 : 0.04);
        x.fillRect(x0, y0, cw, ch);

        // Crisp 2.5px DAW clip header accent bar.
        x.globalAlpha = audible ? (dark ? 0.85 : 0.72) : 0.28;
        x.fillRect(x0, y0, cw, 2.5);

        // Subtle internal bar gridlines inside the clip.
        if (bpb > 0 && px(bpb) >= 18) {
          x.globalAlpha = dark ? 0.09 : 0.08;
          for (let b = s.start + bpb; b < s.end - 1e-6; b += bpb) {
            x.fillRect(Math.round(px(b)), y0 + 2.5, 1, ch - 2.5);
          }
        }

        // Inset note viewport so notes never touch the clip edges.
        x.beginPath();
        x.rect(x0 + 3, y0 + 4, Math.max(0, cw - 6), ch - 7);
        x.clip();

        const baseAlpha = audible ? 0.92 : 0.3;
        if (isDrums(l) && drumRows.length) {
          const rh = innerH / Math.max(drumRows.length, 1);
          const nh = Math.min(4.5, Math.max(2, rh * 0.62));
          for (const hh of l.drumHits) {
            const bt = hh.step / 4;
            if (bt < s.start - 0.1 || bt >= s.end) continue;
            const row = drumRows.indexOf(hh.drum);
            const nx = Math.max(x0 + 3, px(bt));
            const nw = Math.min(4, Math.max(2, px(0.14)));
            const ny = innerTop + row * rh + (rh - nh) / 2;
            const vScale = 0.5 + 0.5 * ((hh.vel ?? 100) / 127);
            x.globalAlpha = baseAlpha * vScale;
            roundRect(x, nx, ny, nw, nh, 1);
            x.fill();
          }
        } else if (l.notes.length) {
          const nh = Math.min(4.5, Math.max(2, (innerH / range) * 0.78));
          for (const n of l.notes) {
            if (n.start >= s.end || n.start + n.dur <= s.start) continue;
            const ns = Math.max(n.start, s.start), ne = Math.min(n.start + n.dur, s.end);
            const nx = Math.max(x0 + 3, px(ns) + 0.5);
            const right = Math.min(x1 - 3, px(ne) - 1);
            const nw = Math.max(2.5, right - nx);
            const ny = innerTop + ((hi + pad - n.pitch) / range) * (innerH - nh);
            const vScale = 0.62 + 0.38 * ((n.vel ?? 96) / 127);
            x.globalAlpha = baseAlpha * vScale;
            roundRect(x, nx, ny, nw, nh, Math.min(1.8, nh / 2));
            x.fill();
          }
        }
        x.restore();

        // Delicate outer hairline border.
        x.save();
        x.strokeStyle = color;
        x.globalAlpha = audible ? (dark ? 0.28 : 0.22) : 0.14;
        x.lineWidth = 1;
        roundRect(x, x0 + 0.5, y0 + 0.5, cw - 1, ch - 1, r);
        x.stroke();
        x.restore();
      }
      x.globalAlpha = 1;
    }
  }

  // Rendered stem: one clip over its length and its real peaks, mirrored around the middle.
  function drawStem(x, l, color, w, h, L, dark, audible) {
    const secToPx = (sec) => ((sec * ir.bpm) / 60 / L) * w;
    const x0 = Math.round(Math.min(w - 8, secToPx(l.offsetSec || 0))) + 2;
    const x1 = Math.round(Math.min(w, secToPx((l.offsetSec || 0) + (l.duration || 0))) || w) - 2;
    const cw = Math.max(4, x1 - x0), y0 = 6, ch = h - 12, r = 6;
    if (l.region) {
      x.globalAlpha = dark ? 0.16 : 0.12; x.fillStyle = color;
      x.fillRect(secToPx(l.region.start), 0, Math.max(2, secToPx(l.region.end) - secToPx(l.region.start)), h);
    }
    x.save();
    roundRect(x, x0, y0, cw, ch, r);
    x.clip();
    x.fillStyle = color;
    x.globalAlpha = audible ? (dark ? 0.13 : 0.08) : (dark ? 0.06 : 0.04);
    x.fillRect(x0, y0, cw, ch);
    x.globalAlpha = audible ? (dark ? 0.85 : 0.72) : 0.28;
    x.fillRect(x0, y0, cw, 2.5);
    const st = loadedStem(l.stemUrl);
    x.globalAlpha = audible ? 0.88 : 0.28;
    const mid = y0 + 2.5 + (ch - 2.5) / 2, amp = (ch - 14) / 2;
    if (!st) {
      x.fillRect(x0 + 6, mid - 0.5, Math.max(0, cw - 12), 1);
    } else {
      const { data } = st.peaks;
      let top = 0.05; for (const v of data) if (v > top) top = v;
      const padX = 5, innerW = Math.max(2, cw - padX * 2);
      for (let i = 0; i < innerW; i += 2.5) {
        const a = Math.floor((i / innerW) * data.length), b = Math.max(a + 1, Math.floor(((i + 2.5) / innerW) * data.length));
        let m = 0; for (let k = a; k < b && k < data.length; k++) if (data[k] > m) m = data[k];
        const bh = Math.max(1.2, (m / top) * amp);
        roundRect(x, x0 + padX + i, mid - bh, 1.6, bh * 2, 0.8);
        x.fill();
      }
    }
    x.restore();
    x.save();
    x.strokeStyle = color;
    x.globalAlpha = audible ? (dark ? 0.28 : 0.22) : 0.14;
    x.lineWidth = 1;
    roundRect(x, x0 + 0.5, y0 + 0.5, cw - 1, ch - 1, r);
    x.stroke();
    x.restore();
    x.globalAlpha = 1;
  }

  function roundRect(x, a, b, w, h, r) { x.beginPath(); x.roundRect ? x.roundRect(a, b, w, h, r) : x.rect(a, b, w, h); }

  let scrubBeat = null; // non-null while dragging the Energy Wave playhead so rAF ticks never fight the pointer
  function drawPlayhead(beat) {
    if (rack?.open) rack.setPlayheadBeat(beat);
    if (scrubBeat != null) return;
    const bpb = meterBeats(ir.meter), bar = Math.floor(beat / bpb) + 1, inBar = Math.floor(beat % bpb) + 1;
    $("vb-pos").textContent = `Bar ${bar}.${inBar}`;
    const tm = $("vb-time");
    if (tm && ir.layers.length) tm.textContent = fmt((beat * 60) / (ir.bpm || 120));
    if (ir.layers.length) waveTick(beat);
    const first = lanes.querySelector(".vb-clip");
    if (!first) return;
    const host = $("vb-arrange").getBoundingClientRect(), b = first.getBoundingClientRect();
    const L = timelineBeats(ir) || 1;
    playhead.style.transform = `translateX(${b.left - host.left + (beat / L) * b.width}px)`;
    if (!engine.playing && $("vb-play").classList.contains("on")) renderTransport();
  }

  // ---------- Vibe view: one song header, the Energy Wave with its curve, instrument tiles, starters when empty
  const SVGNS = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attrs = {}) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
  const keyLabel = (k) => String(k).replace(/ (\w)/, (m, c) => ` ${c.toUpperCase()}`);
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const secEnergy = (s) => (energyLive?.id === s.id ? energyLive.energy : s.energy);
  const smooth = (t) => t * t * (3 - 2 * t);
  let activeSec = -1;
  let waveFrame = 0;

  function renderVibe() {
    const empty = !ir.layers.length;
    const title = $("vv-title");
    if (document.activeElement !== title) title.value = ir.title || "";
    title.size = Math.max(4, title.value.length + 1);
    $("vv-meta").textContent = `${ir.bpm} BPM · ${keyLabel(ir.key)}`;
    dec?.syncHeader();
    $("vv-stage").hidden = empty;
    $("vv-strip").hidden = empty;
    $("vv-empty").hidden = !empty;
    if ($("vv-lab")) $("vv-lab").hidden = empty;
    if (empty) renderStarterCards($("vv-empty"));
    else { renderWave(); renderTiles(); }
  }

  // Curve geometry: section midpoints in px, the energy (0..1) at any x eases between them.
  function waveModel() {
    const svg = $("vv-wave"), w = svg.clientWidth, h = svg.clientHeight;
    const spans = sectionSpans(ir), L = timelineBeats(ir) || 1;
    const top = 18, bot = h - 14;
    const pts = spans.map((s) => ({ x: ((s.start + s.end) / 2 / L) * w, e: secEnergy(s) / 100, s }));
    const energyAt = (x) => {
      if (!pts.length) return 0.7;
      if (x <= pts[0].x) return pts[0].e;
      for (let i = 1; i < pts.length; i++) if (x <= pts[i].x) { const a = pts[i - 1], b = pts[i]; return a.e + (b.e - a.e) * smooth((x - a.x) / Math.max(1, b.x - a.x)); }
      return pts[pts.length - 1].e;
    };
    const eY = (e) => bot - 4 - e * (bot - top - 8);
    return { svg, w, h, spans, L, top, bot, pts, energyAt, eY };
  }

  // Each audible layer's activity per column (sustained notes, drum hits, stem peaks), normalized and smoothed.
  function layerEnvelopes(N, L) {
    const out = [];
    ir.layers.forEach((l, li) => {
      if (!engine.audible(l)) return;
      const bins = new Float32Array(N);
      const col = (beat) => Math.max(0, Math.min(N - 1, Math.floor((beat / L) * N)));
      if (isStem(l)) {
        const st = loadedStem(l.stemUrl), spb = 60 / ir.bpm;
        const b0 = (l.offsetSec || 0) / spb, b1 = b0 + (l.duration || 0) / spb;
        for (let c = col(b0); c <= col(Math.max(b0, b1 - 1e-6)); c++) {
          let v = 0.6;
          if (st?.peaks?.data?.length) { const d = st.peaks.data, f = ((c + 0.5) / N * L - b0) / Math.max(1e-6, b1 - b0); v = d[Math.max(0, Math.min(d.length - 1, Math.floor(f * d.length)))] || 0; }
          bins[c] += v;
        }
      } else if (isDrums(l)) {
        for (const hh of l.drumHits) bins[col(hh.step / 4)] += hh.vel / 127;
      } else {
        for (const n of l.notes) for (let c = col(n.start), e = col(n.start + n.dur - 1e-6); c <= e; c++) bins[c] += n.vel / 127;
      }
      let max = 0; for (const v of bins) if (v > max) max = v;
      const sm = new Float32Array(N);
      for (let c = 0; c < N; c++) { let a = 0, k = 0; for (let d = -2; d <= 2; d++) { const j = c + d; if (j >= 0 && j < N) { a += bins[j] * (3 - Math.abs(d)); k += 3 - Math.abs(d); } } sm[c] = max ? a / k / max : 0; }
      out.push({ l, li, env: sm });
    });
    return out;
  }

  // Catmull-Rom through points, as cubic Beziers (optional yClamp keeps steep energy drops from overshooting the stage).
  function curvePath(pts, move = true, yClamp = null) {
    if (!pts.length) return "";
    const cy = (y) => (yClamp ? Math.max(yClamp[0], Math.min(yClamp[1], y)) : y);
    let d = move ? `M${pts[0][0].toFixed(1)} ${cy(pts[0][1]).toFixed(1)}` : `L${pts[0][0].toFixed(1)} ${cy(pts[0][1]).toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      const c1 = [p1[0] + (p2[0] - p0[0]) / 6, cy(p1[1] + (p2[1] - p0[1]) / 6)], c2 = [p2[0] - (p3[0] - p1[0]) / 6, cy(p2[1] - (p3[1] - p1[1]) / 6)];
      d += ` C${c1[0].toFixed(1)} ${c1[1].toFixed(1)} ${c2[0].toFixed(1)} ${c2[1].toFixed(1)} ${p2[0].toFixed(1)} ${cy(p2[1]).toFixed(1)}`;
    }
    return d;
  }

  function renderWave() {
    const m = waveModel(), { svg, w, h, spans, L, top, bot, pts, energyAt, eY } = m;
    if (!w || !h) return;
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.classList.toggle("is-before", Boolean(ab));
    svg.replaceChildren();
    const N = Math.max(48, Math.min(260, Math.round(w / 6)));
    const xOf = (c) => (c / (N - 1)) * w;
    const cur = spans.findIndex((s) => engine.pos >= s.start && engine.pos < s.end);
    // The playing section sits on a faint band; dividers between sections.
    if (cur >= 0 && (engine.playing || engine.pos > 0)) svg.append(svgEl("rect", { x: (spans[cur].start / L) * w, y: 0, width: ((spans[cur].end - spans[cur].start) / L) * w, height: h, fill: "var(--surface)", opacity: "0.55" }));
    for (const s of spans) if (s.start > 0) svg.append(svgEl("line", { x1: (s.start / L) * w, x2: (s.start / L) * w, y1: 0, y2: h, stroke: "var(--line)", "stroke-dasharray": "3 4", opacity: "0.7" }));
    // Stacked layer bands around the middle line, each as thick as its activity and the section's energy.
    const env = layerEnvelopes(N, L);
    const mid = (top + bot) / 2 + 4, room = (bot - top) * 0.84, share = room / Math.max(2.6, env.length * 0.9);
    const thick = env.map(({ env: e }, i) => Array.from({ length: N }, (_, c) => share * (0.16 + 0.84 * e[c]) * (0.2 + 0.8 * energyAt(xOf(c))) * (0.88 + 0.12 * Math.sin(c * 0.55 + i * 1.7))));
    const total = Array.from({ length: N }, (_, c) => thick.reduce((a, t) => a + t[c], 0));
    const acc = new Float32Array(N);
    env.forEach(({ li }, i) => {
      const upper = [], lower = [];
      for (let c = 0; c < N; c++) {
        const y0 = mid - total[c] / 2 + acc[c];
        upper.push([xOf(c), y0]); lower.push([xOf(c), y0 + thick[i][c]]);
        acc[c] += thick[i][c];
      }
      const d = `${curvePath(upper)} ${curvePath(lower.reverse(), false)} Z`;
      svg.append(svgEl("path", { d, fill: `var(${LAYER_VARS[li % LAYER_VARS.length]})`, class: "vv-band" }));
    });
    // A deconstructed track: its measured loudness over time, a quiet ridge under the editable curve.
    const real = ir.xray?.energyCurve?.total;
    if (real?.length > 1 && ir.xray.durationSec > 0) {
      const toX = (i) => ((((i / (real.length - 1)) * ir.xray.durationSec) * ir.bpm) / 60 / L) * w;
      const ridge = real.map((v, i) => [toX(i), eY(Math.max(0, Math.min(1, v)))]);
      const rd = curvePath(ridge);
      svg.append(svgEl("path", { d: `${rd} L${ridge[ridge.length - 1][0].toFixed(1)} ${h} L0 ${h} Z`, fill: "var(--ink)", opacity: "0.045", class: "vv-real" }));
      svg.append(svgEl("path", { d: rd, fill: "none", stroke: "var(--ink)", "stroke-width": "1.2", "stroke-dasharray": "2 4", opacity: "0.28", class: "vv-real" }));
    }
    // Energy curve: soft fill beneath, the line, a handle per section.
    const line = Array.from({ length: N }, (_, c) => [xOf(c), eY(energyAt(xOf(c)))]);
    const d = curvePath(line, true, [10, h - 10]);
    svg.append(svgEl("path", { d: `${d} L${w} ${h} L0 ${h} Z`, fill: "var(--layer-1)", opacity: "0.06" }));
    svg.append(svgEl("path", { d, fill: "none", stroke: "var(--layer-1)", "stroke-width": "2.2", "stroke-linecap": "round", class: "vv-curve" }));
    pts.forEach((p, i) => {
      const on = energyLive?.id === p.s.id || i === cur;
      const g = svgEl("circle", { cx: p.x, cy: eY(p.e), r: on ? 6.5 : 5, class: "vv-handle", "data-id": p.s.id, fill: "var(--surface)", stroke: "var(--layer-1)", "stroke-width": "2.2" });
      svg.append(g);
    });
    const ph = svgEl("line", { id: "vv-ph", x1: 0, x2: 0, y1: 0, y2: h, stroke: "var(--amber)", "stroke-width": "2", "stroke-linecap": "round" });
    const phCap = svgEl("polygon", { id: "vv-ph-cap", points: "-5,0 5,0 0,7", fill: "var(--amber)" });
    const phTagG = svgEl("g", { id: "vv-ph-tag", opacity: "0" });
    phTagG.append(
      svgEl("rect", { x: -22, y: 10, width: 44, height: 20, rx: 6, fill: "var(--ink)" }),
      svgEl("text", { id: "vv-ph-txt", x: 0, y: 24, "text-anchor": "middle", fill: "var(--on-ink)", "font-size": "11", "font-weight": "600", "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace" }),
    );
    svg.append(ph, phCap, phTagG);
    waveTick(scrubBeat ?? engine.pos, true);
    renderSections(cur);
  }

  function renderSections(cur) {
    const host = $("vv-secs"); host.replaceChildren();
    const spans = sectionSpans(ir), L = timelineBeats(ir) || 1;
    spans.forEach((s, i) => {
      const e = secEnergy(s);
      const b = btn(`vv-sec${i === cur ? " on" : ""}${focus?.sectionId === s.id ? " is-focused" : ""}`, "");
      b.dataset.secId = s.id;
      const pct = ((s.end - s.start) / L) * 100;
      b.style.width = `${pct}%`;
      b.dataset.ftip = `${s.name} · ${s.bars} ${s.bars === 1 ? "bar" : "bars"} · Energy ${e} · Shift-click to focus`;
      b.setAttribute("aria-label", `${s.name}, ${s.bars} bars, energy ${e}`);
      const inner = el("span", "vv-sec-inner");
      inner.append(el("span", "vv-sec-name", s.name), el("span", "vv-sec-e", String(e)), el("span", "vv-sec-dot"));
      b.append(inner);
      b.onclick = (ev) => {
        if (ev.altKey || ev.shiftKey) { toggleSectionFocus(s.id); return; }
        engine.seek(s.start);
        if (!engine.playing) { engine.play(s.start); renderTransport(); }
        drawPlayhead(s.start);
      };
      host.append(b);
    });
    activeSec = cur;
  }

  // Per frame: the wave's playhead and the section highlight (the wave redraws only when the section changes).
  function waveTick(beat, force = false) {
    const ph = document.getElementById("vv-ph"), svg = $("vv-wave");
    if (!ph || !svg.clientWidth) return;
    const w = svg.clientWidth, L = timelineBeats(ir) || 1, x = Math.max(0, Math.min(w, (beat / L) * w));
    const show = engine.playing || beat > 0 || scrubBeat != null;
    ph.setAttribute("x1", x.toFixed(1)); ph.setAttribute("x2", x.toFixed(1));
    ph.style.opacity = show ? "1" : "0";
    const cap = document.getElementById("vv-ph-cap");
    if (cap) { cap.setAttribute("transform", `translate(${x.toFixed(1)},0)`); cap.style.opacity = show ? "1" : "0"; }
    const tag = document.getElementById("vv-ph-tag");
    if (tag) {
      const tx = Math.max(26, Math.min(w - 26, x));
      tag.setAttribute("transform", `translate(${tx.toFixed(1)},0)`);
      tag.setAttribute("opacity", scrubBeat != null ? "1" : "0");
      if (scrubBeat != null) {
        const txt = document.getElementById("vv-ph-txt");
        if (txt) txt.textContent = fmt((beat * 60) / (ir.bpm || 120));
      }
    }
    if (force) return;
    const cur = sectionSpans(ir).findIndex((s) => beat >= s.start && beat < s.end);
    if (cur !== activeSec && !energyLive) renderWave();
  }

  // Drag a handle up or down: the curve and the wave follow live; release commits set_section_energy.
  // Drag anywhere else left/right to scrub the playhead smoothly; releasing plays right from that spot.
  function bindWave() {
    const svg = $("vv-wave");
    let drag = null;
    const local = (e) => { const r = svg.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const beatAtX = (x) => clamp01(x / Math.max(1, svg.clientWidth)) * (timelineBeats(ir) || 1);
    const nearPlayhead = (x) => {
      const w = svg.clientWidth, L = timelineBeats(ir) || 1;
      if (!w || (!engine.playing && !(engine.pos > 0))) return false;
      const phX = (engine.pos / L) * w;
      return Math.abs(x - phX) <= 10;
    };
    const nearHandle = (p) => {
      const m = waveModel();
      let best = null, bestD = 24;
      for (const q of m.pts) { const dx = Math.abs(q.x - p.x), dy = Math.abs(m.eY(q.e) - p.y); if (dx < 22 && dy < 30 && dx + dy * 0.5 < bestD) { best = q; bestD = dx + dy * 0.5; } }
      return best ? { q: best, m } : null;
    };
    const updateScrubVisuals = (beat) => {
      scrubBeat = beat;
      waveTick(beat, true);
      const bpb = meterBeats(ir.meter), bar = Math.floor(beat / bpb) + 1, inBar = Math.floor(beat % bpb) + 1;
      $("vb-pos").textContent = `Bar ${bar}.${inBar}`;
      const tm = $("vb-time");
      if (tm && ir.layers.length) tm.textContent = fmt((beat * 60) / (ir.bpm || 120));
      const spans = sectionSpans(ir);
      const cur = spans.findIndex((s) => beat >= s.start && beat < s.end);
      if (cur !== activeSec) {
        activeSec = cur;
        const btns = $("vv-secs")?.children || [];
        for (let i = 0; i < btns.length; i++) btns[i].classList.toggle("on", i === cur);
      }
    };
    const redraw = () => { if (waveFrame) return; waveFrame = requestAnimationFrame(() => { waveFrame = 0; renderWave(); }); };
    svg.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !ir.layers.length) return;
      const p = local(e), hit = nearPlayhead(p.x) ? null : nearHandle(p);
      svg.setPointerCapture(e.pointerId);
      if (hit) {
        drag = { kind: "energy", id: hit.q.s.id, name: hit.q.s.name, from: hit.q.s.energy };
        energyLive = { id: drag.id, energy: drag.from };
        svg.classList.add("dragging");
        redraw();
      } else {
        const beat = beatAtX(p.x);
        drag = { kind: "seek", beat };
        svg.classList.add("scrubbing");
        updateScrubVisuals(beat);
      }
    });
    svg.addEventListener("pointermove", (e) => {
      const p = local(e);
      if (!drag) {
        svg.style.cursor = !ir.layers.length ? "default" : nearPlayhead(p.x) ? "ew-resize" : nearHandle(p) ? "ns-resize" : "pointer";
        return;
      }
      if (drag.kind === "energy") {
        const m = waveModel();
        const v = Math.round(clamp01((m.bot - 4 - p.y) / (m.bot - m.top - 8)) * 100);
        if (v !== energyLive.energy) { energyLive = { id: drag.id, energy: v }; redraw(); }
      } else {
        drag.beat = beatAtX(p.x);
        updateScrubVisuals(drag.beat);
      }
    });
    const end = (e) => {
      const d = drag; drag = null;
      if (!d) return;
      svg.classList.remove("dragging", "scrubbing");
      if (d.kind === "seek") {
        scrubBeat = null;
        if (e.type === "pointercancel") { drawPlayhead(engine.pos); return; }
        const beat = Math.max(0, Math.min(d.beat, Math.max(0, (timelineBeats(ir) || 1) - 0.05)));
        engine.seek(beat);
        if (!engine.playing) { engine.play(beat); renderTransport(); }
        renderWave();
        drawPlayhead(beat);
        return;
      }
      const value = energyLive?.energy;
      energyLive = null;
      if (value == null || value === d.from) { renderWave(); return; }
      applyAssistantPatch({ ops: [{ op: "set_section_energy", sectionId: d.id, energy: value, scaleVelocity: true }], message: `${d.name} energy ${value}`, overrideFocus: true });
    };
    svg.addEventListener("pointerup", end);
    svg.addEventListener("pointercancel", end);
  }

  // Mix helpers for 1-click Solo, Mute and DAW shortcuts.
  function toggleSoloLayer(id, { additive = false } = {}) {
    leaveAb();
    const next = structuredClone(ir);
    const target = next.layers.find((x) => x.id === id);
    if (!target) return;
    const soloed = next.layers.filter((x) => x.solo);
    if (additive) {
      target.solo = !target.solo;
      if (target.solo) target.muted = false;
    } else if (target.solo && soloed.length === 1) {
      target.solo = false;
    } else {
      for (const x of next.layers) x.solo = x.id === id;
      target.muted = false;
    }
    setWorking(next);
  }
  function clearSolo() {
    if (!ir.layers.some((x) => x.solo)) return false;
    leaveAb();
    const next = structuredClone(ir);
    for (const x of next.layers) x.solo = false;
    setWorking(next);
    return true;
  }
  function resetMix() {
    if (!ir.layers.some((x) => x.solo || x.muted)) return false;
    leaveAb();
    const next = structuredClone(ir);
    for (const x of next.layers) { x.solo = false; x.muted = false; }
    setWorking(next);
    return true;
  }
  function unlockAll() {
    if (!ir.layers.some((x) => x.locked)) return false;
    leaveAb();
    const next = structuredClone(ir);
    for (const x of next.layers) x.locked = false;
    setWorking(next);
    return true;
  }

  // Body-level floating tooltip for controls inside scrollable containers (never clipped by overflow-y: auto).
  const ftipEl = el("div", "vv-ftip");
  ftipEl.setAttribute("role", "tooltip");
  document.body.append(ftipEl);
  let ftipTimer = 0, ftipTarget = null;
  function hideFtip() { clearTimeout(ftipTimer); ftipTimer = 0; ftipTarget = null; ftipEl.classList.remove("show"); }
  function showFtip(target) {
    const text = target?.dataset?.ftip;
    if (!text) { hideFtip(); return; }
    ftipEl.textContent = text;
    ftipEl.classList.add("show");
    const r = target.getBoundingClientRect();
    const tw = ftipEl.offsetWidth, th = ftipEl.offsetHeight;
    const left = Math.max(8, Math.min(r.left + r.width / 2 - tw / 2, innerWidth - tw - 8));
    const top = r.top - th - 7 >= 8 ? r.top - th - 7 : r.bottom + 7;
    ftipEl.style.left = `${Math.round(left)}px`;
    ftipEl.style.top = `${Math.round(top)}px`;
  }
  document.addEventListener("pointerover", (e) => {
    const t = e.target?.closest?.("[data-ftip]");
    if (!t || t === ftipTarget) return;
    hideFtip();
    ftipTarget = t;
    ftipTimer = setTimeout(() => { if (ftipTarget === t && t.isConnected) showFtip(t); }, 320);
  });
  document.addEventListener("pointerout", (e) => {
    if (!ftipTarget) return;
    if (!e.relatedTarget || !ftipTarget.contains(e.relatedTarget)) hideFtip();
  });
  document.addEventListener("pointerdown", hideFtip, true);
  window.addEventListener("scroll", hideFtip, true);

  // Channel Rows: fixed-height scrollable list with laser-aligned columns (On/Off, Name, Sound, Volume, Only, Editor, Lock).
  const tileEls = new Map();
  function renderTiles() {
    const host = $("vv-tiles");
    const seen = new Set();
    let soloCount = 0, mutedCount = 0, lockedCount = 0, audibleCount = 0;
    let firstSoloName = "";
    ir.layers.forEach((l, i) => {
      if (l.solo) { soloCount++; if (!firstSoloName) firstSoloName = displayLayerName(l); }
      if (l.muted) mutedCount++;
      if (l.locked) lockedCount++;
      if (engine.audible(l)) audibleCount++;
      seen.add(l.id);
      let row = tileEls.get(l.id);
      if (!row) {
        row = el("div", "vv-row");
        const sw = btn("ch-sw", ""); sw.setAttribute("role", "switch");
        const nameWrap = el("div", "ch-name");
        const nameEl = el("span", "ch-name-text");
        nameWrap.append(el("span", "ch-dot"), nameEl);
        const soundBtn = btn("ch-sound", "");
        soundBtn.innerHTML = `${ICON.fx}<span class="ch-sound-text"></span><span class="ch-fx-dot"></span>`;
        const volWrap = el("div", "ch-vol-wrap");
        const vol = el("input", "ch-vol"); vol.type = "range"; vol.min = "0"; vol.max = "100"; vol.step = "1";
        const volPct = el("span", "ch-vol-pct");
        volWrap.append(vol, volPct);
        const onlyBtn = btn("ch-only", "");
        onlyBtn.innerHTML = `${ICON.headphones}<span>Only</span>`;
        const editBtn = btn("ch-edit", "");
        editBtn.innerHTML = `<span class="ch-edit-ic"></span><span class="ch-edit-text"></span>`;
        const lockBtn = btn("ch-lock", "");
        row.append(sw, nameWrap, soundBtn, volWrap, onlyBtn, editBtn, lockBtn);

        const id = l.id;
        sw.onclick = (e) => { e.stopPropagation(); editLayer(id, (y) => { y.muted = !y.muted; if (y.muted && y.solo) y.solo = false; }); };
        nameWrap.onclick = (e) => { e.stopPropagation(); toggleLayerFocus(id); };
        nameWrap.ondblclick = () => {
          const x = ir.layers.find((y) => y.id === id); if (!x) return;
          if (isDrums(x)) openDrumRack(id);
          else if (!isStem(x)) hooks.openLayerInRoll(structuredClone(x), structuredClone(ir));
          else hooks.showStudio?.();
        };
        soundBtn.onclick = (e) => {
          e.stopPropagation();
          const x = ir.layers.find((y) => y.id === id); if (!x) return;
          if (isStem(x)) hooks.showStudio?.();
          else openFxPopover(id, e.currentTarget);
        };
        vol.oninput = () => {
          leaveAb();
          const pct = Math.round(Number(vol.value));
          vol.style.setProperty("--v", `${pct}%`);
          volPct.textContent = `${pct}%`;
          volWrap.dataset.ftip = `Volume ${pct}%`;
          const layer = ir.layers.find((x) => x.id === id);
          if (!layer) return;
          layer.volume = pct / 100;
          engine.setSong(ir);
        };
        vol.onchange = () => setWorking(ir, { quiet: true });
        onlyBtn.onclick = (e) => { e.stopPropagation(); toggleSoloLayer(id, { additive: e.shiftKey }); };
        editBtn.onclick = (e) => {
          e.stopPropagation();
          const x = ir.layers.find((y) => y.id === id); if (!x) return;
          if (isDrums(x)) openDrumRack(id);
          else if (!isStem(x)) hooks.openLayerInRoll(structuredClone(x), structuredClone(ir));
          else hooks.showStudio?.();
        };
        lockBtn.onclick = (e) => { e.stopPropagation(); editLayer(id, (y) => { y.locked = !y.locked; }); };
        row.oncontextmenu = (e) => {
          const x = ir.layers.find((y) => y.id === id);
          if (!x || isStem(x)) return;
          e.preventDefault();
          openFxPopover(id, soundBtn);
        };
        tileEls.set(l.id, row);
      }
      row.style.setProperty("--c", `var(${LAYER_VARS[i % LAYER_VARS.length]})`);
      const label = displayLayerName(l);
      const audible = engine.audible(l);
      const drums = isDrums(l), stem = isStem(l), melodic = !drums && !stem;
      const customFx = (melodic && (hasCustomFx(l) || l.instrument === "synth_plugin"))
        || (drums && Object.keys(l.drumPieces || {}).length > 0);
      row.classList.toggle("muted", !audible);
      row.classList.toggle("solo", Boolean(l.solo));
      row.classList.toggle("locked", Boolean(l.locked));
      row.classList.toggle("has-fx", customFx);
      row.classList.toggle("is-focused", focus?.layerId === l.id);

      const sw = row.querySelector(".ch-sw");
      sw.classList.toggle("on", !l.muted);
      sw.setAttribute("aria-checked", String(!l.muted));
      sw.setAttribute("aria-label", l.muted ? `Turn on ${label}` : `Turn off ${label}`);
      sw.dataset.ftip = l.muted ? `Turn on ${label}` : `Turn off ${label}`;

      const nameWrap = row.querySelector(".ch-name");
      const nameEl = row.querySelector(".ch-name-text");
      nameEl.textContent = label;
      const numHint = i < 9 ? ` · key ${i + 1}` : "";
      nameWrap.dataset.ftip = focus?.layerId === l.id ? `Producer is focused on ${label} · click to release` : `${label}${numHint} · click to focus Producer`;

      const soundBtn = row.querySelector(".ch-sound");
      const soundText = stem ? "Audio Stem" : (layerLabel(l) || label);
      soundBtn.querySelector(".ch-sound-text").textContent = soundText;
      soundBtn.classList.toggle("is-stem", stem);
      soundBtn.setAttribute("aria-label", `${label} tone and FX`);
      soundBtn.dataset.ftip = stem ? "Audio stem - open in Studio" : drums ? "Change drum kit or open Drum Rack" : "Change instrument, Tone, FX Rack & Synth";

      const volWrap = row.querySelector(".ch-vol-wrap");
      const vol = row.querySelector(".ch-vol");
      const volPct = row.querySelector(".ch-vol-pct");
      const pct = Math.round(Math.max(0, Math.min(1, Number(l.volume ?? 0.8))) * 100);
      if (document.activeElement !== vol) {
        vol.value = String(pct);
        vol.style.setProperty("--v", `${pct}%`);
        volPct.textContent = `${pct}%`;
      }
      vol.setAttribute("aria-label", `${label} volume`);
      volWrap.dataset.ftip = `Volume ${pct}%`;

      const onlyBtn = row.querySelector(".ch-only");
      onlyBtn.classList.toggle("active", Boolean(l.solo));
      onlyBtn.setAttribute("aria-label", l.solo ? `Stop listening only to ${label}` : `Listen only to ${label}`);
      onlyBtn.setAttribute("aria-pressed", String(Boolean(l.solo)));
      onlyBtn.dataset.ftip = l.solo ? "Show all instruments (Shift+click for multiple)" : `Listen only to ${label} (Shift+click for multiple)`;

      const editBtn = row.querySelector(".ch-edit");
      const editText = drums ? "Drum Rack" : stem ? "Studio" : "Notes";
      const editIcon = drums ? ICON.grid : stem ? ICON.wave : ICON.piano;
      editBtn.querySelector(".ch-edit-ic").innerHTML = editIcon;
      editBtn.querySelector(".ch-edit-text").textContent = editText;
      editBtn.setAttribute("aria-label", drums ? `Open Drum Rack for ${label}` : stem ? `Open ${label} in Studio` : `Edit notes for ${label}`);
      editBtn.dataset.ftip = drums ? "Open FL Drum Rack step sequencer" : stem ? "Open audio stem in Studio" : "Open notes in Piano Roll";

      const lockBtn = row.querySelector(".ch-lock");
      lockBtn.innerHTML = l.locked ? ICON.lockOn : ICON.lockOff;
      lockBtn.classList.toggle("active", Boolean(l.locked));
      lockBtn.setAttribute("aria-label", l.locked ? `Unlock ${label}` : `Lock ${label}`);
      lockBtn.setAttribute("aria-pressed", String(Boolean(l.locked)));
      lockBtn.dataset.ftip = l.locked ? "Locked - Producer will not edit this track" : "Lock to protect from Producer edits";

      host.append(row);
    });
    for (const [id, r] of tileEls) if (!seen.has(id)) { r.remove(); tileEls.delete(id); }
    host.hidden = ir.layers.length === 0;

    // Header bar above the fixed-height scroll container: live count, solo exit, mix resets, and + Add instrument.
    const meta = $("vv-strip-meta");
    if (!meta) return;
    meta.hidden = ir.layers.length === 0;
    if (ir.layers.length === 0) return;
    meta.replaceChildren();
    const countLabel = audibleCount === ir.layers.length
      ? `${ir.layers.length} ${ir.layers.length === 1 ? "instrument" : "instruments"}`
      : `${audibleCount} of ${ir.layers.length} playing`;
    meta.append(el("span", "vv-strip-count", countLabel));
    if (soloCount > 0) {
      const soloTag = el("span", "vv-solo-pill");
      const text = soloCount === 1 ? `Listening only to ${firstSoloName}` : `Listening only to ${soloCount} instruments`;
      soloTag.innerHTML = `${ICON.headphones}<span></span>`;
      soloTag.querySelector("span").textContent = text;
      const clearBtn = btn("vv-solo-clear", "Show all", () => clearSolo());
      soloTag.append(clearBtn);
      meta.append(soloTag);
    }
    meta.append(el("span", "grow"));
    if (soloCount === 0 && mutedCount > 0) {
      const b = btn("vv-strip-act", "Turn all on", () => resetMix());
      b.dataset.ftip = "Turn every instrument back on";
      meta.append(b);
    }
    if (lockedCount >= 2) {
      const b = btn("vv-strip-act", "Unlock all", () => unlockAll());
      b.dataset.ftip = "Allow Producer to edit all instruments";
      meta.append(b);
    }
    const add = btn("vv-strip-add", "+ Add instrument", () => hooks.focusProducer?.("Add "));
    add.dataset.ftip = "Ask Producer to add a new instrument";
    meta.append(add);
  }

  // ---------- starters: four complete songs that load and play at once, or a blank song
  function loadStarter(id) {
    const song = buildStarter(id);
    if (!song) throw new Error(`No starter "${id}"`);
    leaveAb();
    engine.stop(); engine.pos = 0; loopId = null; engine.loop = null;
    if (ir.layers.length || history.version) history.newBranch(song.title);
    setWorking({ ...song, id: `song-${Date.now().toString(36)}` }, { commit: `Starter: ${song.title}` });
    hooks.syncUrl();
    engine.play(); renderTransport(); drawPlayhead(engine.pos);
    return `Loaded ${song.title}`;
  }

  function starterCard(s, onPick) {
    const b = btn("starter-card", "", () => { onPick?.(); try { loadStarter(s.id); } catch (e) { hooks.toast(String(e.message || e)); } });
    b.dataset.starter = s.id;
    b.append(el("b", "", s.title), el("span", "", s.tag));
    b.title = `${s.genre} · ${s.bpm} BPM · ${keyLabel(s.key)}`;
    return b;
  }
  function renderStarterCards(host) {
    if (host.childElementCount === STARTERS.length) return;
    host.replaceChildren(...STARTERS.map((s) => starterCard(s)));
  }
  const starterPop = el("div", "popover vb-menu starter-pop"); starterPop.setAttribute("popover", ""); document.body.append(starterPop);
  function openStarters(anchor) {
    starterPop.replaceChildren();
    const grid = el("div", "starter-grid");
    grid.append(...STARTERS.map((s) => starterCard(s, () => starterPop.hidePopover())));
    const blank = btn("vb-menu-item", "Blank song", () => { starterPop.hidePopover(); startCanvas("New idea"); });
    starterPop.append(grid, blank);
    starterPop.showPopover();
    const r = anchor.getBoundingClientRect();
    starterPop.style.left = `${Math.max(12, Math.min(r.right - starterPop.offsetWidth, innerWidth - starterPop.offsetWidth - 12))}px`;
    starterPop.style.top = `${r.bottom + 6}px`;
  }

  // ---------- Version pill (v12 ▾) + Any-to-Any Compare banner
  function renderAb() {
    const vBtn = $("ver-btn"), vLbl = $("ver-label");
    const log = history.log();
    const curV = history.version;
    if (vBtn) {
      vBtn.hidden = !log.length;
      vBtn.classList.toggle("comparing", Boolean(ab));
      if (vLbl) vLbl.textContent = ab ? `${ab.otherV} ↔ ${ab.baseV}` : (curV || "v1");
    }
    const bar = $("cmp-bar");
    if (!bar) return;
    bar.hidden = !ab;
    if (!ab) return;
    const aBtn = $("cmp-a"), bBtn = $("cmp-b");
    aBtn.textContent = ab.otherV;
    bBtn.textContent = ab.baseV;
    aBtn.setAttribute("aria-pressed", String(ab.side === "other"));
    bBtn.setAttribute("aria-pressed", String(ab.side === "head"));
    $("cmp-diff").textContent = ab.diff?.summary || "";
    $("cmp-restore").textContent = `Restore ${ab.otherV}`;
  }

  // ---------- master bus strip (Studio · Tracks): drag for instant sound, release commits set_bus
  const BUS_LABEL = { warmth: "Warmth", space: "Space", glue: "Glue", sidechain: "Sidechain" };
  function renderDsp() {
    for (const input of document.querySelectorAll("#dsp-strip input[data-bus]")) {
      if (busLive) continue;
      input.value = String(ir.bus[input.dataset.bus]);
      input.style.setProperty("--v", `${ir.bus[input.dataset.bus]}%`);
    }
    renderSoundFont();
  }
  function renderSoundFont() {
    const st = sound.soundFontStatus();
    const state = st.ready ? "ready" : st.loading ? "loading" : "synth";
    const label = st.ready ? st.name || "SoundFont" : st.loading ? "Loading SoundFont..." : "Synth";
    const dot = $("sf-dot");
    if (dot) { dot.dataset.state = state; dot.dataset.tip = label; dot.setAttribute("aria-label", label); }
    const pill = $("sb-sf-pill"), nm = $("sb-sf-name");
    if (pill) { pill.dataset.state = state; pill.dataset.tip = st.ready ? `SoundFont loaded: ${label}` : label; }
    if (nm) nm.textContent = st.ready ? label.replace(/\.sf[23]$/i, "").replace(/[-_]+/g, " ") : st.loading ? "Loading..." : "Synth";
  }
  for (const input of document.querySelectorAll("#dsp-strip input[data-bus]")) {
    const k = input.dataset.bus;
    input.oninput = () => {
      busLive = { ...(busLive || ir.bus), [k]: Number(input.value) };
      input.style.setProperty("--v", `${input.value}%`);
      sound.ensure(); sound.setBus(busLive);
    };
    input.onchange = () => {
      const v = Number(input.value);
      busLive = null;
      if (v === ir.bus[k]) return;
      runOps([{ op: "set_bus", [k]: v }], `${BUS_LABEL[k]} ${v}`);
    };
  }

  if ($("ver-btn")) $("ver-btn").onclick = openVersionPop;
  if ($("cmp-a")) $("cmp-a").onclick = () => toggleAb("other");
  if ($("cmp-b")) $("cmp-b").onclick = () => toggleAb("head");
  if ($("cmp-restore")) $("cmp-restore").onclick = () => { if (ab) restoreVersion(ab.otherV); };
  if ($("cmp-copy")) $("cmp-copy").onclick = () => { if (ab) duplicateProject(history.branch, { fromV: ab.otherV, title: `${ab.head.title || "Song"} (${ab.otherV})` }); };
  if ($("cmp-close")) $("cmp-close").onclick = () => { if (leaveAb()) render(); };
  $("vv-title").onchange = () => {
    const t = $("vv-title").value.trim().slice(0, 60);
    if (!t || t === (ab ? ab.head.title : ir.title)) { $("vv-title").value = ir.title; return; }
    leaveAb();
    setWorking({ ...ir, title: t }, { commit: `Rename to ${t}` });
  };
  $("vv-title").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } else if (e.key === "Escape") { e.target.value = ir.title; e.target.blur(); } };
  $("vv-meta").onclick = () => openVersionMenu();
  $("vv-starters").onclick = (e) => openStarters(e.currentTarget);
  bindWave();
  new ResizeObserver(() => { if (ir.layers.length) renderWave(); }).observe($("vv-stage"));

  // ---------- sound menu (instrument or drum kit pill)
  const menu = el("div", "popover vb-menu"); menu.setAttribute("popover", ""); document.body.append(menu);
  function openSoundMenu(l, anchor) {
    menu.replaceChildren();
    if (isDrums(l)) {
      for (const k of DRUM_KITS) menu.append(menuItem(k.label, k.id === l.drumKit, () => {
        previewKit(k.id);
        editLayer(l.id, (x) => { x.drumKit = k.id; }, `Switch ${l.name} to ${k.label}`);
        menu.hidePopover();
      }));
    } else {
      for (const cat of INSTRUMENT_CATEGORIES.filter((c) => c.id !== "all")) {
        menu.append(el("div", "vb-menu-cat", cat.label));
        for (const inst of INSTRUMENTS.filter((i) => i.category === cat.id)) menu.append(menuItem(inst.label, inst.id === l.instrument, () => {
          sound.previewInstrument(inst.id);
          editLayer(l.id, (x) => { x.instrument = inst.id; }, `Switch ${l.name} to ${inst.label}`);
          menu.hidePopover();
        }));
      }
    }
    menu.showPopover();
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.min(r.left, innerWidth - menu.offsetWidth - 12)}px`;
    menu.style.top = `${Math.max(12, Math.min(r.bottom + 6, innerHeight - menu.offsetHeight - 12))}px`;
  }
  const menuItem = (label, on, fn) => { const b = btn("vb-menu-item", label, fn); b.setAttribute("aria-pressed", String(on)); return b; };

  // ---------- layer actions (the lane's "⋯"): every action is a song-patch op, committed as one version
  function runOps(ops, message) {
    leaveAb();
    const res = applyPatch(ir, { ops, message });
    if (!res.applied.length) { hooks.toast(res.skipped[0]?.reason ? `Not changed: ${res.skipped[0].reason}` : "Nothing changed"); return null; }
    return setWorking(res.ir, { commit: res.message });
  }

  // ---------- Layer Tone & Guitar Rig popover (full manual parity with Producer's set_layer_fx)
  function hasCustomFx(l) {
    if (!l || isDrums(l) || isStem(l) || !l.fx) return false;
    const f = normalizeFx(l.fx);
    return f.drive > 0.005 || f.chorus > 0.005 || f.delay > 0.005 || f.reverb > 0.005
      || Math.abs(f.pan) > 0.005 || Math.abs(f.tone - 0.5) > 0.01 || Math.abs(f.sustain - 0.5) > 0.01 || rackIsCustom(l.fx);
  }
  // The layer popover: instrument (or kit) on top, then Tone | FX Rack | Synth for note layers, or the Drum Rack
  // shortcut for drums. Sliders play live and commit one version on release.
  let fxPop = null; // { layerId, renderPop, anchor } while open
  function openFxPopover(layerId, anchor) {
    const pop = $("fx-pop");
    const layer = ir.layers.find((x) => x.id === layerId);
    if (!pop || !layer || isStem(layer)) return;
    const place = () => {
      const r = (fxPop?.anchor?.isConnected ? fxPop.anchor : anchor).getBoundingClientRect();
      const w = pop.offsetWidth || 300, h = pop.offsetHeight || 340;
      const left = Math.max(12, Math.min(r.left, innerWidth - w - 12));
      const top = r.bottom + 8 + h <= innerHeight - 12 ? r.bottom + 8 : Math.max(12, Math.min(r.top - h - 8, innerHeight - h - 12));
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    };
    const renderPop = () => {
      const l = ir.layers.find((x) => x.id === layerId);
      if (!l || isStem(l)) { try { pop.hidePopover(); } catch {} return; }
      pop.replaceChildren();
      pop.classList.toggle("is-drums", isDrums(l));
      const head = el("div", "fx-head");
      head.append(el("b", "", l.name));

      if (isDrums(l)) {
        pop.classList.remove("is-wide");
        const kitWrap = el("div", "fx-inst-wrap");
        const kitSel = el("select", "fx-inst"); kitSel.setAttribute("aria-label", `${l.name} kit`);
        for (const k of DRUM_KITS) { const o = new Option(k.label, k.id); if (k.id === l.drumKit) o.selected = true; kitSel.append(o); }
        kitSel.onchange = () => { const k = DRUM_KIT_MAP[kitSel.value]; editLayer(layerId, (x) => { x.drumKit = kitSel.value; }, `Switch ${l.name} to ${k?.label || kitSel.value}`); previewInstrumentInContext("drums", { layerId, drumKit: kitSel.value }); };
        kitWrap.append(kitSel);
        kitWrap.insertAdjacentHTML("beforeend", ICON.updown);
        const open = btn("prk-open-rack", "Open Drum Rack", () => { try { pop.hidePopover(); } catch {} openDrumRack(layerId); });
        open.insertAdjacentHTML("beforeend", ICON.arrowR);
        pop.append(head, kitWrap, open);
        return;
      }

      const instId = normalizeInstrument(l.instrument);
      const eff = effectiveLayerFx(instId, l.fx);
      head.append(btn("fx-reset", "Reset", () => { editLayer(layerId, (x) => { x.fx = normalizeFx({}); }, `Reset ${l.name} tone`); renderPop(); }));
      const instWrap = el("div", "fx-inst-wrap");
      const sel = el("select", "fx-inst");
      sel.setAttribute("aria-label", `${l.name} instrument`);
      for (const cat of INSTRUMENT_CATEGORIES.filter((c) => c.id !== "all")) {
        const og = document.createElement("optgroup"); og.label = cat.label;
        for (const inst of INSTRUMENTS.filter((i) => i.category === cat.id)) {
          const opt = document.createElement("option");
          opt.value = inst.id; opt.textContent = inst.label;
          if (inst.id === instId) opt.selected = true;
          og.append(opt);
        }
        sel.append(og);
      }
      sel.onchange = () => {
        const nextInst = sel.value;
        editLayer(layerId, (x) => { x.instrument = nextInst; }, `Switch ${l.name} to ${INSTRUMENT_MAP[nextInst]?.label || nextInst}`);
        previewInstrumentInContext(nextInst, { layerId });
        renderPop();
      };
      instWrap.append(sel);
      instWrap.insertAdjacentHTML("beforeend", ICON.updown);

      const tabs = buildPluginRackTabs({
        layer: l,
        fx: { ...readFx(l.fx), ...eff },
        synth: l.synth || null,
        onFxChange: (next, { commit = false, label = null } = {}) => {
          leaveAb();
          if (!commit) {
            const cur = ir.layers.find((x) => x.id === layerId);
            if (cur) { cur.fx = { ...next }; engine.channels.get(layerId)?.strip?.setFx(next); }
            return;
          }
          editLayer(layerId, (x) => { x.fx = normalizeFx(next); }, label || `${l.name} FX`);
        },
        onSynthChange: (patch, { commit = false, label = null, setInstrument = false } = {}) => {
          leaveAb();
          if (!commit) { const cur = ir.layers.find((x) => x.id === layerId); if (cur) cur.synth = patch; return; }
          editLayer(layerId, (x) => { x.synth = patch; if (setInstrument) x.instrument = "synth_plugin"; }, label || `${l.name} synth`);
          if (setInstrument) { renderPop(); auditionSynth(layerId, patch); }
        },
        onAudition: (patch) => auditionSynth(layerId, patch),
        // Locks are a working-state preference: saved with the song, no version of their own.
        onParamLocksChange: (locks) => {
          leaveAb();
          const cur = ir.layers.find((x) => x.id === layerId);
          if (!cur) return;
          cur.paramLocks = { ...(locks || {}) };
          setWorking(ir, { quiet: true });
        },
        onTabChange: (tab) => { pop.classList.toggle("is-wide", tab !== "tone"); if (pop.matches(":popover-open")) requestAnimationFrame(place); },
      });
      pop.append(head, instWrap, tabs);
    };

    fxPop = { layerId, renderPop, anchor };
    pop.ontoggle = (e) => { if (e.newState === "closed") fxPop = null; };
    renderPop();
    try { pop.showPopover(); } catch {}
    place();
  }
  // Re-draw an open popover after a change from outside it (the Producer, undo).
  function refreshFxPop() {
    const pop = $("fx-pop");
    if (fxPop && pop?.matches(":popover-open")) fxPop.renderPop();
  }
  // A short phrase on the layer's own strip, so the FX Rack is heard on the synth too.
  function auditionSynth(layerId, patch) {
    engine.ensure(); sound.resume(); engine.syncChannels();
    const out = engine.channels.get(layerId)?.strip?.input || null;
    const t = engine.ctx.currentTime + 0.04;
    [48, 55, 60, 64].forEach((p, i) => sound.note(p, t + i * 0.12, 0.34, 0.78, "synth_plugin", out, { synth: patch }));
  }

  // ---------- Drum Rack: a step sequencer for one drum layer, over the workspace (Vibe or Studio)
  const centerEl = root?.closest("main") || document.querySelector("main.center") || document.querySelector(".center");
  const rackHost = el("section", "dr-panel"); rackHost.id = "drum-rack"; rackHost.setAttribute("aria-label", "Drum Rack"); rackHost.hidden = true;
  centerEl?.append(rackHost);
  const auditionChannels = new Map(); // kit -> drum channel used for auditions
  function previewKit(kitId) {
    engine.ensure(); sound.resume();
    preloadKits(engine.ctx, new Set([kitId]));
    const ch = engine.drums.channel(kitId, 0.8);
    const t = engine.ctx.currentTime + 0.03;
    engine.drums.trigger(ch, "kick", t, 115); engine.drums.trigger(ch, "ch", t + 0.18, 90); engine.drums.trigger(ch, "snare", t + 0.36, 110);
    setTimeout(() => engine.drums.disconnect(ch), 1500);
  }
  function auditionDrum(voice, vel = 110, { kit = null, piece = null } = {}) {
    const l = ir.layers.find((x) => x.id === rackLayerId);
    engine.ensure(); sound.resume();
    const k = kit || l?.drumKit || "lofi";
    const kits = new Set([k]); if (piece?.kit) kits.add(piece.kit);
    preloadKits(engine.ctx, kits);
    let ch = auditionChannels.get(k);
    if (!ch) { ch = engine.drums.channel(k, 0.8); auditionChannels.set(k, ch); }
    ch.input.gain.setTargetAtTime(Math.max(0.2, l?.volume ?? 0.8), engine.ctx.currentTime, 0.01);
    const p = piece ? { ...piece, muted: false, solo: false } : null;
    engine.drums.trigger(ch, voice, engine.ctx.currentTime + 0.012, vel, { piece: p, ratchet: 1, stepSec: 15 / (ir.bpm || 120) });
  }
  async function loadDrumSample(voice, file) {
    const decode = drumMod.decodeCustomDrumSample;
    if (typeof decode !== "function") throw new Error("Custom one-shots need the updated drum engine");
    if (file.size > 15 * 1024 * 1024) throw new Error("That file is too large for a one-shot");
    const ctx = engine.ensure();
    const bytes = await file.arrayBuffer();
    let h = 0x811c9dc5;
    for (const c of `${file.name}|${file.size}|${file.lastModified}`) { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
    const id = `user-${h.toString(36)}`;
    await decode(ctx, id, bytes, { name: file.name });
    return id;
  }
  const rackCtx = {
    layer: () => ir.layers.find((x) => x.id === rackLayerId) || null,
    song: () => ir,
    layers: () => ir.layers,
    edit(fn) {
      leaveAb();
      const l = rackCtx.layer(); if (!l) return;
      fn(l);
      pendingDrumEdit = l.name;
      engine.setSong(ir);
    },
    save() { if (!rackCtx.layer()) return; setWorking(ir, { quiet: true }); drawClips(); },
    commit(label) { leaveAb(); pendingDrumEdit = null; setWorking(ir, { commit: label }); },
    setKit(kitId) {
      const l = rackCtx.layer(); if (!l || l.drumKit === kitId) return;
      previewKit(kitId);
      editLayer(l.id, (x) => { x.drumKit = kitId; }, `Switch ${l.name} to ${DRUM_KIT_MAP[kitId]?.label || kitId}`);
    },
    audition: auditionDrum,
    previewKit,
    loadSample: loadDrumSample,
    switchLayer(id) {
      const l = ir.layers.find((x) => x.id === id); if (!l) return;
      if (isDrums(l)) { openDrumRack(id); return; }
      closeDrumRack();
      if (!isStem(l)) hooks.openLayerInRoll(structuredClone(l), structuredClone(ir));
    },
    close: () => closeDrumRack(),
    toast: (t) => hooks.toast(t),
  };
  function commitDrumEdits() {
    if (!pendingDrumEdit) return null;
    const name = pendingDrumEdit; pendingDrumEdit = null;
    leaveAb();
    return setWorking(ir, { commit: `Edit ${name} in Drum Rack` });
  }
  function openDrumRack(layerId) {
    const l = ir.layers.find((x) => x.id === layerId);
    if (!l || !isDrums(l)) return false;
    leaveAb();
    if (rackLayerId && rackLayerId !== layerId) commitDrumEdits();
    try { menu.hidePopover(); } catch {}
    try { $("fx-pop")?.hidePopover(); } catch {}
    hooks.showTracks?.(); // the Piano Roll steps aside; it comes back when a melodic layer is opened
    const fresh = !rack?.open;
    rackLayerId = layerId;
    rack ||= createDrumRack(rackHost, rackCtx);
    rackHost.hidden = false;
    centerEl?.classList.add("has-drum-rack");
    engine.ensure();
    rack.mount();
    if (fresh && engine.playing) rack.showBeat(engine.pos);
    return true;
  }
  function closeDrumRack({ commit = true } = {}) {
    if (!rackLayerId) return;
    if (commit) commitDrumEdits(); else pendingDrumEdit = null;
    rackLayerId = null;
    rack?.destroy();
    rackHost.hidden = true;
    centerEl?.classList.remove("has-drum-rack");
    requestAnimationFrame(() => { drawClips(); drawPlayhead(engine.pos); if (ir.layers.length) renderWave(); });
  }
  function syncDrumRack() {
    if (!rackLayerId) return;
    const l = rackCtx.layer();
    if (!l || !isDrums(l)) { closeDrumRack({ commit: false }); return; }
    rack?.render();
  }
  // The Piano Roll or the Cover panel opening elsewhere closes the rack; Escape closes it too.
  const rackWatch = new MutationObserver(() => {
    if (rackLayerId && ($("roll-drawer")?.hidden === false || $("cover-panel")?.hidden === false)) closeDrumRack();
  });
  for (const id of ["roll-drawer", "cover-panel"]) if ($(id)) rackWatch.observe($(id), { attributes: true, attributeFilter: ["hidden"] });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !rackLayerId) return;
    const t = e.target;
    if (t?.closest?.("input:not([type=range]), textarea, select, [contenteditable=true]") || document.querySelector(":popover-open, dialog[open]")) return;
    e.preventDefault(); e.stopImmediatePropagation();
    closeDrumRack();
  }, true);

  function openLayerMenu(l, anchor) {
    menu.replaceChildren();
    const item = (label, fn, { locks = false, danger = false } = {}) => {
      const b = menuItem(label, false, () => { menu.hidePopover(); fn(); });
      if (danger) b.classList.add("danger");
      if (locks && l.locked) { b.disabled = true; b.title = "Locked - unlock to change"; }
      menu.append(b);
    };
    const melodic = !isStem(l) && !isDrums(l);
    if (melodic) item("Tone & FX...", () => openFxPopover(l.id, anchor));
    if (isDrums(l)) item("Drum Rack...", () => openDrumRack(l.id));
    if (!isStem(l)) item("Duplicate", () => runOps([{ op: "duplicate_layer", layerId: l.id }], `Duplicate ${l.name}`));
    if (melodic) {
      item("Octave +1", () => runOps([{ op: "transpose", layerId: l.id, semitones: 12 }], `${l.name} up an octave`), { locks: true });
      item("Octave -1", () => runOps([{ op: "transpose", layerId: l.id, semitones: -12 }], `${l.name} down an octave`), { locks: true });
      item("Split at C4", () => runOps([{ op: "split_layer_by_pitch", layerId: l.id, splitPitch: 60 }], `Split ${l.name} at C4`), { locks: true });
    }
    if (isStem(l) && caps.sheetsage2) {
      item("Extract Notes", () => extractLayerNotes(l.id).catch((e) => hooks.toast(String(e.message || e))));
      if (extracts.has(l.id)) menu.lastChild.disabled = true;
    }
    item("Rename", () => renameLayer(l.id));
    item("Delete", () => runOps([{ op: "remove_layer", layerId: l.id }], `Remove ${l.name}`), { locks: true, danger: true });
    menu.showPopover();
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(12, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 12))}px`;
    menu.style.top = `${Math.max(12, Math.min(r.bottom + 4, innerHeight - menu.offsetHeight - 12))}px`;
  }

  // In place: the lane name becomes a field; Enter or leaving it saves, Escape cancels.
  function renameLayer(id) {
    const nameEl = lanes.querySelector(`.vb-lane[data-id="${CSS.escape(id)}"] .vb-lane-name`);
    const l = ir.layers.find((x) => x.id === id);
    if (!nameEl || !l) return;
    const field = el("input", "vb-rename"); field.value = l.name; field.maxLength = 40; field.setAttribute("aria-label", "Layer name");
    nameEl.replaceWith(field); field.focus(); field.select();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true;
      const next = field.value.trim();
      if (save && next && next !== l.name) editLayer(id, (x) => { x.name = next; }, `Rename ${l.name} to ${next}`);
      else renderLanes();
    };
    field.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); finish(true); } else if (e.key === "Escape") { e.preventDefault(); finish(false); } e.stopPropagation(); };
    field.onblur = () => finish(true);
  }

  // ---------- stem audio -> editable notes (SheetSage2 on the Studio)
  const extracts = new Map(); // layer id -> progress text

  // Score time -> seconds at the score's own tempo, shifted by where the transcribed audio starts on this
  // project's timeline, then seconds -> beats at the project tempo. Every voice lands in the one layer.
  function scoreNotesAt(abc, startSec) {
    const model = fromABC(abc);
    const spw = 240 / (model.tempo || 120), bps = ir.bpm / 60;
    return model.voices.flatMap((v) => v.notes)
      .map((n) => ({ pitch: n.pitch, start: +((startSec + n.start * spw) * bps).toFixed(4), dur: +Math.max(1 / 64, n.dur * spw * bps).toFixed(4), vel: 96 }))
      .filter((n) => n.start >= 0)
      .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  }

  // ---------- neural composing
  const keyName = (k) => { const { tonic, acc, mode } = keyParts(k); return `${tonic}${acc} ${mode}`; };
  const slugId = (name, taken) => {
    const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "layer";
    let id = base, n = 2;
    while (taken.has(id)) id = `${base.slice(0, 20)}-${n++}`;
    taken.add(id); return id;
  };

  // A note layer composed by ACE Music in score-only mode (the engine behind Generate Melody), locked to this song's
  // tempo, key, meter and length. Always appends onto the current song (or replaces targetLayerId) - never resets or
  // abandons the user's current branch.
  async function composeScoreLayer(p = {}) {
    leaveAb();
    const prompt = String(p.prompt || "").trim();
    if (!prompt) throw new Error("Describe what to compose");
    const mode = p.mode === "replace" ? "replace" : "append";
    let target = null;
    if (mode === "replace") {
      target = findLayer(p.targetLayerId);
      if (!target) throw new Error(`No layer "${p.targetLayerId}" to replace`);
      if (isStem(target) || isDrums(target)) throw new Error(`${target.name} is not a note layer`);
      if (target.locked) throw new Error(`${target.name} is locked`);
    }
    const empty = !ir.layers.length;
    const bpm = empty && Number(p.bpm) > 0 ? Math.min(220, Math.max(40, Number(p.bpm))) : ir.bpm;
    const key = empty && p.key ? keyName(p.key) : ir.key;
    const bpb = meterBeats(ir.meter);
    const bars = Number(p.bars) > 0 ? Math.min(64, Math.round(Number(p.bars))) : empty ? Math.max(4, Math.round((30 * bpm) / 60 / bpb)) : totalBars(ir);
    const name = String(p.name || "").trim().slice(0, 40) || target?.name || titleCase(String(p.role || "melody"));
    const inst = p.instrument ? String(p.instrument) : null;
    const instLabel = inst ? (INSTRUMENT_MAP[normalizeInstrument(inst)]?.label || inst) : null;
    const busy = `compose:${Date.now()}`;
    extracts.set(busy, `Composing ${name}...`);
    pendingLanes.set(busy, { name, sub: instLabel ? `Composing · ${instLabel}` : "Composing notes...", kind: "notes", branch: history.branch });
    renderRuler(); renderLanes(); renderRenderStatus();
    try {
      const body = { caption: prompt, abc: true, music: false, duration: Math.round(Math.min(240, Math.max(10, (bars * bpb * 60) / bpm))), bpm: Math.round(bpm), keyscale: keyToKeyscale(key) };
      const beats = Number(ir.meter.split("/")[0]);
      if ([2, 3, 4, 6].includes(beats)) body.timesignature = beats;
      const { abc } = await hooks.composeScore(body);
      // The song may have changed while the composer worked: mount onto what is there now.
      leaveAb();
      const fill = !ir.layers.length;
      // The composer writes a score of its own length; the requested bars (or the song) are the limit.
      const want = bars * bpb;
      const voices = scoreToLayerNotes(fromABC(abc), { lengthBeats: fill ? want : Math.min(totalBeats(ir), Number(p.bars) > 0 ? want : Infinity) });
      if (!voices.length) throw new Error("The composer returned no notes");
      const pick = mode !== "replace" && (fill || p.splitVoices === true) ? voices : [richestVoice(voices)];
      const next = structuredClone(ir);
      let count = 0;
      if (mode === "replace") {
        const t = next.layers.find((l) => l.id === target.id);
        if (!t) throw new Error(`${target.name} is no longer in the project`);
        Object.assign(t, { notes: pick[0].notes, promptPhrase: prompt }, inst ? { instrument: inst } : {}, p.role ? { role: String(p.role) } : {});
        freshIds.add(t.id);
        count = t.notes.length;
      } else {
        const taken = new Set(next.layers.map((l) => l.id));
        pick.forEach((v, i) => {
          const nm = i === 0 ? name : `${name} ${v.name || i + 1}`;
          const id = slugId(nm, taken);
          next.layers.push({ id, name: nm.slice(0, 40), role: i === 0 ? String(p.role || "melody") : "chords", instrument: inst || "piano", locked: false, volume: 0.85, notes: v.notes, promptPhrase: prompt });
          freshIds.add(id);
          count += v.notes.length;
        });
        if (fill) {
          const end = Math.max(...pick.flatMap((v) => v.notes.map((n) => n.start + n.dur)));
          Object.assign(next, { bpm, key, sections: partSections(Math.max(4, Math.ceil(end / bpb - 1e-9))) });
          if (next.title === "Untitled Vibe") next.title = name;
        }
      }
      pendingLanes.delete(busy);
      setWorking(next, { commit: `Compose ${name}` });
      return `Composed ${name} (${count} notes)`;
    } finally { extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus(); }
  }

  // A whole band from a prompt: a full ACE Music track, then its 6 Demucs stems as Vibe lanes once it is done.
  async function jamToStems(p = {}) {
    const caption = String(p.caption || "").trim();
    if (!caption) throw new Error("Describe the band and the song");
    if (!caps.stems) throw new Error("Stem splitting is not available");
    const body = { caption, abc: true, music: true, duration: Math.round(Math.min(600, Math.max(10, Number(p.duration) || 120))) };
    if (String(p.lyrics || "").trim()) body.lyrics = String(p.lyrics).trim();
    if (Number(p.bpm) > 0) body.bpm = Math.round(Math.min(220, Math.max(40, Number(p.bpm))));
    if (p.key) body.keyscale = keyToKeyscale(keyName(p.key));
    const reply = await hooks.startRender(body);
    if (!reply?.id) throw new Error("ACE Music did not start the track");
    const busy = `jam:${reply.id}`;
    extracts.set(busy, "Composing the band...");
    pendingLanes.set(busy, { name: "Live Band", sub: "Composing band...", kind: "audio", branch: history.branch });
    renderRuler(); renderLanes(); renderRenderStatus();
    let done = false;
    hooks.watchTrack(reply.id, (item) => {
      if (done) return;
      if (!["complete", "stopped", "failed", "paused"].includes(item.status)) {
        const label = `Composing band · ${Math.round(progressOf(item) * 100)}%`;
        extracts.set(busy, label);
        const p = pendingLanes.get(busy); if (p) { p.sub = label; const elText = lanes.querySelector(`.vb-lane[data-pending="${CSS.escape(busy)}"] .vb-pending-text`); if (elText) elText.textContent = label; }
        renderRenderStatus(); return;
      }
      done = true; extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
      if (item.status === "complete") hooks.openInVibe(reply.id); else hooks.toast("The band track did not finish");
    });
    return `Composing the band (${fmt(body.duration)}), then 6 stems`;
  }

  async function extractLayerNotes(ref, { quiet = false } = {}) {
    leaveAb();
    const l = findLayer(ref);
    if (!l) throw new Error(`No layer "${ref}" in this project`);
    if (!isStem(l)) throw new Error(`${l.name} already has notes`);
    if (!caps.sheetsage2) throw new Error("Note extraction is not available on the Studio");
    if (extracts.has(l.id)) throw new Error(`${l.name} is already being transcribed`);
    const url = l.flacUrl || l.stemUrl;
    if (!url) throw new Error(`${l.name} has no audio to read`);
    const stage = (text) => {
      extracts.set(l.id, text);
      pendingLanes.set(l.id, { name: `${l.name} Notes`.slice(0, 40), sub: text, kind: "notes", branch: history.branch });
      const elText = lanes.querySelector(`.vb-lane[data-pending="${CSS.escape(l.id)}"] .vb-pending-text`);
      if (elText) elText.textContent = text; else { renderRuler(); renderLanes(); }
      renderRenderStatus();
    };
    try {
      stage(`Reading ${l.name}...`);
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Could not read ${l.name} (HTTP ${r.status})`);
      const prep = await prepareHum(await r.blob(), { maxSeconds: 900, quietMessage: `${l.name} is silent` });
      const res = await transcribeHum(prep.wav, `${ir.title} - ${l.name}.wav`.replace(/[\\/:*?"<>|]+/g, " "), (s) => stage(s === "upload" ? `Uploading ${l.name}...` : `Transcribing ${l.name}...`));
      const notes = scoreNotesAt(res.abc, (l.offsetSec || 0) + prep.offsetSec);
      if (!notes.length) throw new Error(`No notes found in ${l.name}`);
      leaveAb();
      if (!ir.layers.some((x) => x.id === l.id)) throw new Error(`${l.name} is no longer in this project`);
      const next = structuredClone(ir);
      let id = `${l.id}-notes`.slice(0, 32);
      while (next.layers.some((x) => x.id === id)) id = `${id}-2`;
      const layer = { id, name: `${l.name} Notes`.slice(0, 40), role: "melody", instrument: "piano", notes, volume: 0.8 };
      next.layers.splice(next.layers.findIndex((x) => x.id === l.id) + 1, 0, layer);
      freshIds.add(id);
      pendingLanes.delete(l.id);
      const c = setWorking(next, { commit: `Extract notes from ${l.name}` });
      const label = `${layer.name} · ${INSTRUMENT_MAP.piano?.label || "Piano"}`;
      if (!quiet) hooks.note?.({ content: `Transcribed ${l.name} into ${notes.length} editable notes, placed on its timeline. Change the instrument or open it in the Piano Roll.`, v: c?.v, badges: [{ kind: "add", text: label }] });
      return { label: `Extracted ${notes.length} notes from ${l.name}`, v: c?.v };
    } finally { extracts.delete(l.id); pendingLanes.delete(l.id); renderRuler(); renderLanes(); renderRenderStatus(); }
  }

  // ---------- versions
  function checkout(branch, v) {
    ab = null;
    const wasPlaying = engine.playing;
    history.checkout(branch, v);
    ir = history.working; engine.setSong(ir); applyLoop(); ensureLoaded();
    if (loopId && !sectionSpans(ir).some((s) => s.id === loopId)) { loopId = null; applyLoop(); }
    render();
    hooks.syncUrl();
    if (wasPlaying) { engine.stop(); engine.play(); }
  }

  // ---------- render to ACE Music
  async function renderTrack() {
    leaveAb();
    const button = $("vb-render") || { disabled: false };
    if (!history.version) setWorking(ir, { commit: "Snapshot for render" });
    const v = history.version;
    const branch = history.branch;
    const body = { caption: songIrToCaption(ir), score: songIrToAbc(ir), abc: true, music: true, duration: Math.round(Math.min(600, Math.max(10, songSeconds(ir)))), bpm: Math.round(ir.bpm), keyscale: keyToKeyscale(ir.key) };
    if (ir.lyrics.trim()) body.lyrics = ir.lyrics.trim();
    const beats = Number(ir.meter.split("/")[0]);
    if ([2, 3, 4, 6].includes(beats)) body.timesignature = beats;
    button.disabled = true;
    try {
      const reply = await hooks.startRender(body);
      if (!reply) return;
      history.addRender(v, { id: reply.id, at: Date.now(), status: reply.status || "queued", title: ir.title }, branch);
      followRender(reply.id);
      renderRenderStatus();
    } finally { button.disabled = false; renderTransport(); }
  }

  function followRender(id) {
    hooks.watchTrack(id, (item) => {
      const settled = ["complete", "stopped", "failed", "paused"].includes(item.status);
      history.updateRender(id, { status: item.status, seconds: item.seconds || (item.live?.frontier || 0) / SR, title: item.title || undefined, progress: progressOf(item) });
      renderRenderStatus();
      if (settled && item.status === "complete") hooks.toast("Studio track ready");
    });
  }
  function progressOf(item) {
    const l = item.live || {};
    if (l.frontier && l.duration) return 0.3 + 0.7 * Math.min(1, l.frontier / SR / l.duration);
    return { plan: 0.06, abc: 0.18, music: 0.3 }[l.stage] || 0.03;
  }

  function renderRenderStatus() {
    const host = $("vb-render-status"); host.replaceChildren();
    const r = renderOf();
    if (r && r.status !== "complete") {
      if (r.status === "failed" || r.status === "stopped") host.append(el("span", "vb-render-fail", "Render failed"));
      else host.append(progress(r.status === "queued" ? "Queued" : "Rendering", r.progress || 0.03));
    }
    for (const j of jobs.values()) if (j.branch === history.branch) host.append(progress(jobText(j), null));
    if (stemJob) host.append(progress(stemJob.text, null));
    for (const text of extracts.values()) host.append(progress(text, null));
    renderActions();
  }

  function progress(text, value) {
    const wrap = el("span", "vb-progress");
    wrap.append(el("span", "", text));
    const bar = el("i"); const fill = el("b");
    if (value == null) wrap.classList.add("busy"); else fill.style.width = `${Math.round(value * 100)}%`;
    bar.append(fill); wrap.append(bar);
    return wrap;
  }

  // One-shot synced band from the user's current notes: ACE Music Flash renders the whole band in one pass
  // locked to the song's exact ABC score, then Demucs splits it into 6 synced stems and mutes the dry MIDI draft
  // (mixSource = "stem") so the user hears a tight studio band immediately and can mix or layer on top.
  async function renderToStems(p = {}) {
    leaveAb();
    if (!ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length)) {
      throw new Error("Add or import a melody first so the band has notes to follow");
    }
    const next = structuredClone(ir);
    let touched = false;
    if (String(p.prompt || "").trim()) { next.vibeDna = String(p.prompt).trim().slice(0, 1200); touched = true; }
    if (p.lyrics !== undefined && p.lyrics !== null) { next.lyrics = String(p.lyrics).slice(0, 8000); touched = true; }
    if (touched || !history.version) setWorking(next, { commit: "Arrange full band" });
    const v = history.version;
    const branch = history.branch;
    const dur = Math.round(Math.min(600, Math.max(10, Number(p.duration) > 0 ? Number(p.duration) : songSeconds(ir))));
    const body = {
      caption: songIrToCaption(ir),
      score: songIrToAbc(ir),
      abc: true,
      music: true,
      duration: dur,
      bpm: Math.round(ir.bpm),
      keyscale: keyToKeyscale(ir.key),
    };
    if (ir.lyrics.trim()) body.lyrics = ir.lyrics.trim();
    const beats = Number(ir.meter.split("/")[0]);
    if ([2, 3, 4, 6].includes(beats)) body.timesignature = beats;
    const reply = await hooks.startRender(body);
    if (!reply?.id) throw new Error("ACE Music did not start the render");
    history.addRender(v, { id: reply.id, at: Date.now(), status: reply.status || "queued", title: ir.title }, branch);
    const busy = `band:${reply.id}`;
    extracts.set(busy, "Rendering studio band...");
    pendingLanes.set(busy, { name: "Studio Band", sub: "Rendering full band...", kind: "audio", branch });
    renderRuler(); renderLanes(); renderRenderStatus();
    let done = false;
    hooks.watchTrack(reply.id, async (item) => {
      if (done) return;
      const settled = ["complete", "stopped", "failed", "paused"].includes(item.status);
      const pct = Math.round(progressOf(item) * 100);
      history.updateRender(reply.id, { status: item.status, seconds: item.seconds || (item.live?.frontier || 0) / SR, title: item.title || undefined, progress: progressOf(item) });
      if (!settled) {
        const label = `Rendering band · ${pct}%`;
        extracts.set(busy, label);
        const pen = pendingLanes.get(busy);
        if (pen) { pen.sub = label; const elText = lanes.querySelector(`.vb-lane[data-pending="${CSS.escape(busy)}"] .vb-pending-text`); if (elText) elText.textContent = label; }
        renderRenderStatus();
        return;
      }
      done = true;
      if (item.status !== "complete") {
        extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
        hooks.toast("Studio band render did not finish");
        return;
      }
      await refreshCaps();
      if (caps.stems) {
        const splitLabel = "Splitting into 6 synced tracks...";
        extracts.set(busy, splitLabel);
        const pen = pendingLanes.get(busy);
        if (pen) { pen.sub = splitLabel; const elText = lanes.querySelector(`.vb-lane[data-pending="${CSS.escape(busy)}"] .vb-pending-text`); if (elText) elText.textContent = splitLabel; }
        renderRenderStatus();
        try {
          if (branch && branch !== history.branch && history.branches.includes(branch)) checkout(branch, null);
          const count = await openStems(reply.id, { title: ir.title, studioOnly: true, quietPending: true });
          extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
          if (count > 0) {
            hooks.showTracks?.();
            hooks.note?.({
              content: `Full studio band is ready (${count} synced tracks) - switched playback to Studio so the dry synth draft stays out of the way. Press **Play** to hear the band locked to your melody, mute or solo any track, or add one extra layer with **+ Layer**.`,
              v: history.version,
              badges: [{ kind: "add", text: `Studio Band (${count} stems)` }],
            });
            hooks.toast(`Studio band ready · ${count} tracks`);
          }
        } catch (e) {
          extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
          hooks.toast(String(e.message || e));
        }
      } else {
        extracts.delete(busy); pendingLanes.delete(busy); renderRuler(); renderLanes(); renderRenderStatus();
        hooks.toast("Studio track ready");
      }
    });
    return `Rendering full band (${fmt(dur)}), then splitting into stems`;
  }

  // ---------- studio stems
  // Split a finished session on the Studio, mount its audible stems as lanes and load them in parallel.
  async function openStems(sessionId, meta = {}) {
    if (stemJob) return 0;
    const penKey = meta.quietPending ? null : `stems:${sessionId}`;
    stemJob = { text: "Splitting 6 stems..." };
    if (penKey) {
      pendingLanes.set(penKey, { name: meta.title || "Studio Stems", sub: "Splitting into 6 synced tracks...", kind: "audio", branch: history.branch });
      renderRuler(); renderLanes();
    }
    renderRenderStatus();
    try {
      const reply = await splitStems(sessionId);
      leaveAb();
      const set = { sessionId, title: meta.title || "", duration: reply.duration, stems: reply.stems.map((x) => ({ name: x.name, url: x.url, active: x.active, peakDb: x.peak_db, rmsDb: x.rms_db })) };
      if (!ir.layers.length) {
        // An empty project takes the track's tempo, key and length so the timeline and bars line up.
        const bpm = Number(meta.bpm) || ir.bpm;
        const key = meta.keyscale ? String(meta.keyscale).replace("♯", "#").replace("♭", "b") : ir.key;
        const bars = Math.max(1, Math.ceil((reply.duration * bpm) / 60 / meterBeats(ir.meter)));
        ir = normalize({ ...ir, bpm, key, title: meta.title || ir.title, sections: [{ id: "track", name: "Track", bars }] });
      }
      const names = set.stems.filter((x) => x.active).map((x) => x.name);
      if (penKey) pendingLanes.delete(penKey);
      await mountStems(set, names, `Studio stems${meta.title ? ` · ${meta.title}` : ""}`, { replace: true, mute: meta.mute || [], studioOnly: Boolean(meta.studioOnly) });
      return names.length;
    } catch (e) {
      hooks.toast(String(e.message || e));
      return 0;
    } finally {
      if (penKey) pendingLanes.delete(penKey);
      stemJob = null; renderRuler(); renderLanes(); renderRenderStatus(); renderTransport();
    }
  }

  async function mountStems(set, names, message, { replace = false, mute = [], studioOnly = false } = {}) {
    leaveAb();
    const next = structuredClone(ir);
    if (replace) next.layers = next.layers.filter((l) => !(isStem(l) && l.kind === "stem"));
    for (const l of next.layers) if (mute.includes(l.id)) l.muted = true;
    next.stemSet = set;
    for (const name of names) {
      const st = set.stems.find((x) => x.name === name);
      if (!st || next.layers.some((l) => isStem(l) && l.stemUrl === st.url)) continue;
      const id = `stem-${name}`;
      next.layers.push({ id, name: titleCase(name), sourceMode: "stem", stemUrl: st.url, stemName: name, sessionId: set.sessionId, duration: set.duration, peakDb: st.peakDb, rmsDb: st.rmsDb, volume: 0.85 });
      freshIds.add(id);
    }
    if (!next.layers.some((l) => !isStem(l))) next.mixSource = "all";
    else if (studioOnly) next.mixSource = "stem";
    setWorking(next, { commit: message });
    await loadStems(names.map((n) => set.stems.find((x) => x.name === n)?.url).filter(Boolean));
  }

  async function loadStems(urls) {
    const todo = urls.filter((u) => !loadedStem(u));
    if (!todo.length) return;
    let done = 0;
    const own = !stemJob;
    const tick = () => { if (own || stemJob) { stemJob = { text: `Loading ${todo.length} ${todo.length === 1 ? "stem" : "stems"} · ${done}/${todo.length}` }; renderRenderStatus(); } };
    tick();
    await Promise.all(todo.map((u) => ensureStem(u).then(() => { done++; tick(); drawClips(); renderTransport(); }).catch((e) => { done++; hooks.toast(`Stem failed: ${e.message}`); })));
    if (own) { stemJob = null; renderRenderStatus(); }
    engine.setSong(ir);
  }

  function ensureLoaded() { reviveEarCandy(); loadStems(ir.layers.filter(isStem).map((l) => l.stemUrl)); }

  // ---------- master export (parallel O(T) chunked renderer + SF2 + cached buffer + WAV/MP3/M4A/FLAC/MP4)
  const DUCK_PAD_IDS = new Set(["juno", "strings", "choir", "synthbrass"]);
  const isDuckInstrument = (id) => {
    const n = normalizeInstrument(id);
    return INSTRUMENT_MAP[n]?.category === "bass" || DUCK_PAD_IDS.has(n);
  };
  let renderedMixCache = null; // { key, buffer, wav }
  let exportLabel = "";

  const renderCacheKey = (lead, tail, only = null, range = null) => {
    const sf = sound.soundFontStatus?.() || {};
    return `${mixSignature()}|${JSON.stringify(ir.bus || {})}|${sf.ready ? sf.name || "sf" : "synth"}|${lead}|${tail}|${only || ""}|${range ? `${range.start}-${range.end}` : ""}`;
  };

  // only: render one layer alone (a stem for the bundle); range: { start, end } in beats, rendered from beat 0.
  async function renderMix({ lead = 0.05, tail = 2.5, onProgress = null, only = null, range = null } = {}) {
    await sound.preload().catch(() => {});
    const key = renderCacheKey(lead, tail, only, range);
    if (renderedMixCache?.key === key && renderedMixCache.buffer) {
      onProgress?.(1);
      return renderedMixCache.buffer;
    }
    const spb = 60 / ir.bpm;
    const r0 = range ? Math.max(0, range.start) : 0;
    const L = range ? Math.max(0.25, Math.min(timelineBeats(ir), range.end) - r0) : timelineBeats(ir);
    const totalSec = Math.max(0.5, L * spb + lead + tail);
    const totalFrames = Math.ceil(totalSec * SR);
    engine.setSong(ir);

    const noteEvs = [], drumEvs = [], stemLayers = [];
    for (const l of ir.layers) {
      if (!engine.audible(l) || (only && l.id !== only)) continue;
      if (isStem(l)) {
        const st = loadedStem(l.stemUrl);
        if (st) stemLayers.push({ layer: l, buffer: st.buffer });
        continue;
      }
      const track = engine.events.find((e) => e.id === l.id);
      if (!track) continue;
      const inRange = (ev) => ev.beat >= r0 && ev.beat - r0 < L;
      if (isDrums(l)) {
        for (const ev of track.list) {
          if (inRange(ev) && pieceAudible(l, ev.drum)) drumEvs.push({ t: lead + (ev.beat - r0) * spb, layerId: l.id, kit: l.drumKit, vol: l.volume, drum: ev.drum, vel: ev.vel, opts: drumOpts(l, ev, spb / 4), kits: layerKits(l) });
        }
      } else {
        const duck = isDuckInstrument(l.instrument);
        for (const ev of track.list) {
          if (inRange(ev)) {
            noteEvs.push({
              t: lead + (ev.beat - r0) * spb,
              dur: Math.max(0.05, ev.dur * spb * 0.98),
              pitch: ev.pitch,
              vel: ev.vel / 127,
              inst: l.instrument,
              vol: l.volume * 1.1,
              fx: l.fx,
              synth: l.synth || null,
              duck,
            });
          }
        }
      }
    }

    const mainL = new Float32Array(totalFrames), mainR = new Float32Array(totalFrames);
    const duckL = new Float32Array(totalFrames), duckR = new Float32Array(totalFrames);
    const kicks = [];

    // Mix studio stems directly into mainL/R with zero graph overhead.
    for (const { layer, buffer } of stemLayers) {
      const offIdx = Math.round((lead + (layer.offsetSec || 0) - r0 * spb) * SR);
      const bL = buffer.getChannelData(0), bR = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : bL;
      const startI = Math.max(0, -offIdx), endI = Math.min(buffer.length, totalFrames - offIdx);
      const gain = layer.volume;
      for (let i = startI; i < endI; i++) {
        mainL[offIdx + i] += bL[i] * gain;
        mainR[offIdx + i] += bR[i] * gain;
      }
    }

    // Stage A: parallel 4s voice chunks across CPU cores (avoids O(T^2) Chromium BiquadFilter accumulation).
    const activeEnd = Math.max(0.5, L * spb + lead);
    const CHUNK = 4, CHUNK_TAIL = 3.6;
    const nChunks = Math.max(1, Math.ceil(activeEnd / CHUNK));
    const pool = Math.min(6, Math.max(2, (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4));
    let doneChunks = 0;

    const renderGroup = async (cStart, lenSec, groupNotes, groupDrums, outL, outR) => {
      if (!groupNotes.length && !groupDrums.length) return;
      const off = new OfflineAudioContext(2, Math.ceil(lenSec * SR), SR);
      if (groupDrums.length) { const ks = new Set(); for (const d of groupDrums) for (const k of d.kits) ks.add(k); await preloadKits(off, ks); }
      const snd = new SoundEngine();
      Object.assign(snd.settings, sound.settings);
      snd.samples = sound.samples; snd.guitarClean = sound.guitarClean; snd.guitarJazz = sound.guitarJazz; snd.guitarNylon = sound.guitarNylon;
      snd.loading = Promise.resolve(sound.samples);
      snd.soundfont = sound.soundfont;
      snd.ctx = off;
      const sum = off.createGain(); sum.gain.value = 1; sum.connect(off.destination);
      snd.comp = sum; snd.out = sum; snd.bus = null;
      const dm = groupDrums.length ? new DrumMachine(off, sum) : null;
      const dch = new Map(), lch = new Map();
      // One shared send per reverb type (Hall / Room / Plate / Gated), built on first use.
      const revIns = new Map();
      const reverbFor = (type = "hall") => {
        const kind = typeof type === "string" && type ? type : "hall";
        if (revIns.has(kind)) return revIns.get(kind);
        const inp = off.createGain(); inp.gain.value = 1;
        if (typeof off.createConvolver === "function") {
          const conv = off.createConvolver(); conv.buffer = makeImpulse(off, kind);
          const wet = off.createGain(); wet.gain.value = 0.45;
          inp.connect(conv).connect(wet).connect(sum);
        }
        revIns.set(kind, inp);
        return inp;
      };
      // One channel per drum layer, so a closed hat chokes only its own layer's open hat, as it does live.
      for (const d of groupDrums) {
        const k = `${d.layerId}:${d.kit}:${d.vol}`;
        let ch = dch.get(k); if (!ch) { ch = dm.channel(d.kit, d.vol); dch.set(k, ch); }
        dm.trigger(ch, d.drum, Math.max(0, d.t - cStart), d.vel, d.opts);
      }
      for (const n of groupNotes) {
        const instId = normalizeInstrument(n.inst);
        const eff = effectiveLayerFx(instId, n.fx);
        const prof = GUITAR_PROFILES[instId];
        const full = { ...readFx(n.fx), ...eff };
        const k = `${instId}:${n.vol}:${JSON.stringify(full)}`;
        let g = lch.get(k);
        if (!g) {
          g = off.createGain(); g.gain.value = n.vol;
          const needsStrip = Boolean(prof) || eff.drive > 0.005 || eff.chorus > 0.005 || eff.delay > 0.005
            || eff.reverb > 0.005 || Math.abs(eff.pan) > 0.005 || Math.abs(eff.tone - 0.5) > 0.01 || rackIsCustom(full);
          if (needsStrip) {
            const strip = createChannelStrip(off, eff, {
              dest: sum,
              reverbIn: eff.reverb > 0.005 ? reverbFor(full.reverbType) : null,
              reverbFor,
              tapeCurve: sound.master?.tapeCurve || null,
              tubeCurve: sound.tubeCurve || null,
              rig: prof?.rig || null,
              bpm: ir.bpm,
            });
            g.connect(strip.input);
          } else {
            g.connect(sum);
          }
          lch.set(k, g);
        }
        snd.note(n.pitch, Math.max(0, n.t - cStart), n.dur, n.vel, instId, g, { sustain: eff.sustain, synth: n.synth });
      }
      const buf = await off.startRendering();
      const offIdx = Math.round(cStart * SR);
      const bL = buf.getChannelData(0), bR = buf.numberOfChannels > 1 ? buf.getChannelData(1) : bL;
      const lim = Math.min(buf.length, totalFrames - offIdx);
      for (let i = 0; i < lim; i++) { outL[offIdx + i] += bL[i]; outR[offIdx + i] += bR[i]; }
    };

    const chunkJobs = Array.from({ length: nChunks }, (_, ci) => async () => {
      const cStart = ci * CHUNK, cEnd = Math.min(activeEnd, cStart + CHUNK);
      const cDrums = drumEvs.filter((e) => e.t >= cStart && e.t < cEnd);
      for (const d of cDrums) if (d.drum === "kick") kicks.push(d.t);
      const cMain = noteEvs.filter((e) => !e.duck && e.t >= cStart && e.t < cEnd);
      const cDuck = noteEvs.filter((e) => e.duck && e.t >= cStart && e.t < cEnd);
      if (cMain.length || cDrums.length) {
        const maxDur = cMain.reduce((m, e) => Math.max(m, e.dur), 0);
        const lenSec = (cEnd - cStart) + Math.min(8, Math.max(CHUNK_TAIL, maxDur + 1.2));
        await renderGroup(cStart, lenSec, cMain, cDrums, mainL, mainR);
      }
      if (cDuck.length) {
        const maxDur = cDuck.reduce((m, e) => Math.max(m, e.dur), 0);
        const lenSec = (cEnd - cStart) + Math.min(8, Math.max(CHUNK_TAIL, maxDur + 1.2));
        await renderGroup(cStart, lenSec, cDuck, [], duckL, duckR);
      }
      doneChunks++;
      onProgress?.(0.05 + (doneChunks / nChunks) * 0.65);
    });

    let nextJob = 0;
    await Promise.all(Array.from({ length: Math.min(pool, chunkJobs.length) }, async () => {
      while (nextJob < chunkJobs.length) await chunkJobs[nextJob++]();
    }));

    // Stage B: 1-pass MasterBus (Warmth, Tape, Glue, Sidechain, Safety Limiter) with parallel LTI Convolution Reverb.
    const busSpec = normalizeBus(ir.bus);
    const dryBusOff = new OfflineAudioContext(2, totalFrames, SR);
    const bus = new MasterBus(dryBusOff, dryBusOff.destination);
    // Bypass single-core convolver on long songs and run it in parallel slices below.
    const parallelSpace = busSpec.space > 0 && totalSec > 12 && bus.reverb;
    if (parallelSpace) {
      try { bus.reverb.disconnect(); } catch {}
      bus.applySettings({ ...busSpec, space: 0 }, 0);
    } else {
      bus.applySettings(busSpec, 0);
    }
    const mBuf = dryBusOff.createBuffer(2, totalFrames, SR);
    mBuf.copyToChannel(mainL, 0); mBuf.copyToChannel(mainR, 1);
    const mSrc = dryBusOff.createBufferSource(); mSrc.buffer = mBuf; mSrc.connect(bus.input); mSrc.start(0);
    const dBuf = dryBusOff.createBuffer(2, totalFrames, SR);
    dBuf.copyToChannel(duckL, 0); dBuf.copyToChannel(duckR, 1);
    const dSrc = dryBusOff.createBufferSource(); dSrc.buffer = dBuf; dSrc.connect(bus.duck); dSrc.start(0);
    if (busSpec.sidechain > 0) {
      kicks.sort((a, b) => a - b);
      for (const kt of kicks) bus.triggerSidechain(kt);
    }
    const glueBuf = await dryBusOff.startRendering();
    onProgress?.(0.84);

    let finalBuf = glueBuf;
    if (parallelSpace) {
      // Convolve the bus output across parallel slices (LTI superposition), then sum wet + dry cleanly.
      const gL = glueBuf.getChannelData(0), gR = glueBuf.getChannelData(1);
      const wetL = new Float32Array(totalFrames), wetR = new Float32Array(totalFrames);
      const SLICES = Math.min(pool, Math.max(2, Math.ceil(totalSec / 20)));
      const sliceFrames = Math.ceil(totalFrames / SLICES);
      const irTailFrames = Math.ceil(3.0 * SR);
      await Promise.all(Array.from({ length: SLICES }, async (_, si) => {
        const s0 = si * sliceFrames, s1 = Math.min(totalFrames, s0 + sliceFrames);
        if (s0 >= s1) return;
        const len = (s1 - s0) + irTailFrames;
        const cOff = new OfflineAudioContext(2, len, SR);
        const conv = cOff.createConvolver();
        conv.buffer = makeImpulse(cOff, "hall");
        const inBuf = cOff.createBuffer(2, s1 - s0, SR);
        inBuf.copyToChannel(gL.subarray(s0, s1), 0);
        inBuf.copyToChannel(gR.subarray(s0, s1), 1);
        const src = cOff.createBufferSource(); src.buffer = inBuf;
        src.connect(conv).connect(cOff.destination);
        src.start(0);
        const wBuf = await cOff.startRendering();
        const wL = wBuf.getChannelData(0), wR = wBuf.getChannelData(1);
        const lim = Math.min(wBuf.length, totalFrames - s0);
        for (let i = 0; i < lim; i++) { wetL[s0 + i] += wL[i]; wetR[s0 + i] += wR[i]; }
      }));
      const sp = busSpec.space / 100;
      const dryGain = 1 - sp * 0.42, wetGain = sp * 1.15;
      for (let i = 0; i < totalFrames; i++) {
        const l = gL[i] * dryGain + wetL[i] * wetGain;
        const r = gR[i] * dryGain + wetR[i] * wetGain;
        gL[i] = Math.abs(l) <= 0.85 ? l : Math.sign(l) * (0.85 + 0.14 * Math.tanh((Math.abs(l) - 0.85) / 0.14));
        gR[i] = Math.abs(r) <= 0.85 ? r : Math.sign(r) * (0.85 + 0.14 * Math.tanh((Math.abs(r) - 0.85) / 0.14));
      }
      finalBuf = glueBuf;
    }

    onProgress?.(1);
    renderedMixCache = { key, buffer: finalBuf, wav: null };
    return finalBuf;
  }

  // Persisted MP4 Harmonic Orb video export settings (theme defaults to "auto" = matches current UI theme).
  const MP4_PREFS_KEY = "studio.mp4.v1";
  function loadMp4Prefs() {
    try {
      const p = JSON.parse(localStorage.getItem(MP4_PREFS_KEY) || "{}");
      return {
        ratio: VIDEO_RATIOS[p.ratio] ? p.ratio : "16:9",
        theme: ["auto", "dark", "light"].includes(p.theme) ? p.theme : "auto",
      };
    } catch { return { ratio: "16:9", theme: "auto" }; }
  }
  function saveMp4Prefs(p) { try { localStorage.setItem(MP4_PREFS_KEY, JSON.stringify(p)); } catch {} }
  const resolveMp4Dark = (theme) => theme === "dark" ? true : theme === "light" ? false : document.documentElement.dataset.theme === "dark";

  async function exportAudio(format = "wav", opts = {}) {
    if (exporting) return;
    exporting = true; exportLabel = "Exporting..."; renderActions();
    const setStatus = (txt) => {
      exportLabel = txt;
      const b = $("vb-export");
      if (b && b.firstChild?.nodeType === 3) b.firstChild.textContent = txt;
    };
    try {
      const t0 = performance.now();
      const buf = await renderMix({
        onProgress: (p) => setStatus(p < 0.99 ? `Exporting ${Math.round(p * 100)}%` : "Encoding..."),
      });
      const t1 = performance.now();
      if (!renderedMixCache?.wav) renderedMixCache.wav = encodeWav(buf);
      const wav = renderedMixCache.wav;
      const t2 = performance.now();
      let blob = wav;
      let ext = "wav";
      if (format !== "wav") {
        let body = wav;
        let headers = { "Content-Type": "audio/wav" };
        let url = `/api/export/transcode?format=${encodeURIComponent(format)}`;
        if (format === "mp4") {
          const prefs = { ...loadMp4Prefs(), ...opts };
          const dark = resolveMp4Dark(prefs.theme);
          setStatus("Video 0%");
          const vid = await encodeHarmonicOrbVideo(buf, {
            title: String(ir.title || "Untitled Vibe").slice(0, 42),
            subtitle: `${ir.bpm} BPM · ${keyLabel(ir.key)}`,
            ratio: prefs.ratio,
            dark,
            fps: 30,
            onProgress: (p) => setStatus(`Video ${Math.round(p * 100)}%`),
          });
          setStatus("Muxing MP4...");
          const wavBytes = new Uint8Array(await wav.arrayBuffer());
          const packed = new Uint8Array(4 + vid.bytes.length + wavBytes.length);
          new DataView(packed.buffer).setUint32(0, vid.bytes.length, false);
          packed.set(vid.bytes, 4);
          packed.set(wavBytes, 4 + vid.bytes.length);
          body = packed;
          if (vid.kind === "h264") {
            headers = { "Content-Type": "application/x-overtone-h264" };
            url = `/api/export/transcode?format=mp4&fps=${encodeURIComponent(vid.fps || 30)}`;
          } else {
            headers = { "Content-Type": "application/x-overtone-video" };
          }
        } else {
          setStatus(`Encoding ${format.toUpperCase()}...`);
        }
        const r = await fetch(url, { method: "POST", headers, body });
        if (!r.ok) {
          let err = `HTTP ${r.status}`;
          try { const j = await r.json(); if (j.error) err = j.error; } catch {}
          throw new Error(err);
        }
        blob = await r.blob();
        ext = format;
      }
      const name = `${fileBase()}.${ext}`;
      download(blob, name);
      const totalSec = ((performance.now() - t0) / 1000).toFixed(1);
      lastExport = { bytes: blob.size, seconds: buf.duration, name, format: ext, renderMs: Math.round(t1 - t0), encodeMs: Math.round(t2 - t1) };
      hooks.toast(`Exported ${name} (${totalSec}s)`);
    } catch (e) {
      hooks.toast(`Export failed: ${e.message || e}`);
    } finally { exporting = false; exportLabel = ""; renderActions(); }
  }
  const exportMaster = () => exportAudio("wav");
  let lastExport = null;
  const fileBase = () => `${(ir.title || "vibe").replace(/[\\/:*?"<>|]+/g, " ").trim() || "vibe"}${history.version ? ` ${history.version}` : ""}`;
  const hasDraft = () => ir.layers.some((l) => !isStem(l) && (l.notes.length || l.drumHits.length));
  // The draft as a Standard MIDI File and as an ABC score: instant, built from the notes alone.
  function exportMidi() {
    if (!hasDraft()) throw new Error("No note or drum layers to export");
    const name = `${fileBase()}.mid`; download(midiBlob(ir), name); hooks.toast(`Exported ${name}`); return name;
  }
  function exportAbc() {
    if (!ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length)) throw new Error("No note layers to export");
    const name = `${fileBase()}.abc`; download(new Blob([songIrToAbc(ir)], { type: "text/plain" }), name); hooks.toast(`Exported ${name}`); return name;
  }
  const canWav = () => ir.layers.some((l) => engine.audible(l) && (isStem(l) ? loadedStem(l.stemUrl) : l.notes.length || l.drumHits.length));
  function openExportMenu(anchor) {
    menu.replaceChildren();
    menu.classList.add("vb-exp-menu");
    const scroll = el("div", "vb-exp-scroll");
    const hasFfmpeg = caps.export?.ffmpeg !== false && (caps.export?.formats?.includes("mp3") ?? true);
    const mp4Prefs = loadMp4Prefs();
    let sub = null, mp4Btn = null, hideTimer = 0;

    const closeSub = () => {
      clearTimeout(hideTimer);
      if (sub) sub.hidden = true;
      if (mp4Btn) mp4Btn.classList.remove("is-sub-open");
    };
    const scheduleCloseSub = () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(closeSub, 140);
    };
    const openSub = () => {
      if (!sub || !mp4Btn || mp4Btn.disabled) return;
      clearTimeout(hideTimer);
      const mr = menu.getBoundingClientRect();
      const flipLeft = mr.right + 236 > innerWidth && mr.left > 240;
      sub.classList.toggle("flip-left", flipLeft);
      const top = Math.max(0, mp4Btn.offsetTop - scroll.scrollTop - 6);
      sub.style.top = `${top}px`;
      sub.hidden = false;
      mp4Btn.classList.add("is-sub-open");
    };

    const group = (title) => scroll.append(el("div", "vb-exp-head", title));
    const item = (title, subText, tag, fn, enabled = true, { hasSub = false } = {}) => {
      const b = btn("vb-exp-item", "", () => { menu.hidePopover(); try { fn(); } catch (e) { hooks.toast(String(e.message || e)); } });
      b.disabled = !enabled;
      const left = el("span", "vb-exp-l");
      left.append(el("b", "", title));
      const small = subText ? el("small", "", subText) : null;
      if (small) left.append(small);
      const right = el("span", "vb-exp-r");
      right.append(el("span", "vb-exp-tag", tag));
      const chevSlot = el("span", "vb-exp-chev");
      if (hasSub) chevSlot.innerHTML = ICON.chevR;
      right.append(chevSlot);
      b.append(left, right);
      if (hasSub) {
        b.addEventListener("pointerenter", openSub);
        b.addEventListener("focus", openSub);
        b.addEventListener("pointerleave", scheduleCloseSub);
      } else {
        b.addEventListener("pointerenter", scheduleCloseSub);
      }
      scroll.append(b);
      return { btn: b, small };
    };

    const mp4SubText = () => `Harmonic Orb · ${mp4Prefs.ratio} · ${titleCase(mp4Prefs.theme)}`;
    const audioOk = canWav();
    group("Audio");
    if (hasFfmpeg) {
      item("MP3 Audio", "320 kbps · share anywhere", "MP3", () => exportAudio("mp3"), audioOk);
      const mp4Row = item("MP4 Video", mp4SubText(), "MP4", () => exportAudio("mp4", mp4Prefs), audioOk, { hasSub: true });
      mp4Btn = mp4Row.btn;

      // 2nd-depth MP4 flyout submenu: Ratio (16:9 / 1:1 / 9:16), Theme (Auto / Dark / Light), Export CTA.
      sub = el("div", "vb-exp-sub");
      sub.hidden = true;
      sub.addEventListener("pointerenter", () => clearTimeout(hideTimer));
      sub.addEventListener("pointerleave", scheduleCloseSub);

      const makeSeg = (label, opts, current, onPick) => {
        const g = el("div", "vb-sub-group");
        g.append(el("span", "vb-sub-lbl", label));
        const seg = el("div", "vb-sub-seg");
        for (const [val, text, hint] of opts) {
          const sb = btn("", text, (ev) => {
            ev.stopPropagation();
            onPick(val);
            for (const x of seg.children) x.setAttribute("aria-pressed", String(x === sb));
            if (mp4Row.small) mp4Row.small.textContent = mp4SubText();
          });
          sb.setAttribute("aria-pressed", String(val === current));
          if (hint) { sb.dataset.tip = hint; sb.dataset.tipPos = "top"; }
          seg.append(sb);
        }
        g.append(seg);
        return g;
      };

      sub.append(
        makeSeg("Format", [
          ["16:9", "16:9", "1280×720 · X & YouTube"],
          ["1:1", "1:1", "720×720 · Feed"],
          ["9:16", "9:16", "720×1280 · Reels & Shorts"],
        ], mp4Prefs.ratio, (v) => { mp4Prefs.ratio = v; saveMp4Prefs(mp4Prefs); }),
        makeSeg("Theme", [
          ["auto", "Auto", "Follows current app theme"],
          ["dark", "Dark", "Deep obsidian studio"],
          ["light", "Light", "Warm editorial paper"],
        ], mp4Prefs.theme, (v) => { mp4Prefs.theme = v; saveMp4Prefs(mp4Prefs); }),
        btn("btn primary vb-sub-go", "Export MP4", (ev) => {
          ev.stopPropagation();
          menu.hidePopover();
          exportAudio("mp4", mp4Prefs);
        }),
      );
    }
    item("Master WAV", "48 kHz 16-bit lossless", "WAV", () => exportAudio("wav"), audioOk);
    const later = (fn) => () => { fn().catch((e) => hooks.toast(`Export failed: ${e.message || e}`)); };
    item("Seamless Loop", "WAV · tail-wrapped", "LOOP", later(exportSeamlessLoop), audioOk);
    if (hasFfmpeg) {
      item("Apple M4A", "AAC 256 kbps", "M4A", () => exportAudio("m4a"), audioOk);
      item("FLAC Lossless", "Studio compressed", "FLAC", () => exportAudio("flac"), audioOk);
    }
    if (hasDraft() || audioOk) {
      group("Notes & DAW");
      item("Stems Bundle", "WAVs + MIDI + ALS", "ZIP", later(exportStemsBundle), audioOk);
      if (hasDraft()) {
        item("Ableton Live", "Tracks, notes & locators", "ALS", later(exportAbletonAls), true);
        item("Multitrack MIDI", "FL Studio, Logic, Ableton", "MID", exportMidi, true);
        item("Sheet Score", "ABC notation", "ABC", exportAbc, ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length));
      }
    }
    menu.append(scroll);
    if (sub) menu.append(sub);
    menu.showPopover();
    const onToggle = () => {
      if (!menu.matches(":popover-open")) {
        clearTimeout(hideTimer);
        menu.classList.remove("vb-exp-menu");
        menu.removeEventListener("toggle", onToggle);
      }
    };
    menu.addEventListener("toggle", onToggle);
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(12, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 12))}px`;
    menu.style.top = `${r.bottom + 6}px`;
  }

  // ---------- v0.5 Export Pro: master WAV for the Producer's ears, stems bundle, seamless loop, Ableton Live set
  const fileSlug = () => String(ir.title || "vibe").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "vibe";
  const bufToPcm = (buf) => {
    const left = buf.getChannelData(0);
    return { left, right: buf.numberOfChannels > 1 ? buf.getChannelData(1) : left, sampleRate: buf.sampleRate };
  };
  function setExportStatus(txt) {
    exportLabel = txt;
    const b = $("vb-export");
    if (b && b.firstChild?.nodeType === 3) b.firstChild.textContent = txt;
  }
  async function withExport(label, fn) {
    if (exporting) throw new Error("An export is already running");
    exporting = true; exportLabel = label; renderActions();
    try { return await fn(setExportStatus); } finally { exporting = false; exportLabel = ""; renderActions(); }
  }

  // The current mix as 16-bit WAV bytes; maxSeconds renders only the opening span, so a listen pass stays fast.
  async function renderMasterWav({ maxSeconds = 0 } = {}) {
    if (!canWav()) throw new Error("Nothing audible to listen to yet");
    const total = timelineBeats(ir);
    const capBeats = maxSeconds > 0 ? (maxSeconds * ir.bpm) / 60 : 0;
    const range = capBeats > 0 && capBeats < total ? { start: 0, end: capBeats } : null;
    const buf = await renderMix({ lead: 0, tail: range ? 0.5 : 1.5, range });
    const { left, right, sampleRate } = bufToPcm(buf);
    const n = maxSeconds > 0 ? Math.min(left.length, Math.round(maxSeconds * sampleRate)) : left.length;
    return { wavBytes: encodeWav16(left.subarray(0, n), right.subarray(0, n), sampleRate), durationSec: n / sampleRate, sampleRate };
  }

  const bundleLayers = () => ir.layers.filter((l) => engine.audible(l) && (isStem(l) ? loadedStem(l.stemUrl) : l.notes.length || l.drumHits.length));
  // Every audible track rendered alone (same length, bar 1 at sample 0) + the master, MIDI, an Ableton set and a README.
  async function exportStemsBundle() {
    const layers = bundleLayers();
    if (!layers.length) throw new Error("No audible tracks to bundle");
    return withExport("Stems...", async (status) => {
      const t0 = performance.now();
      const rendered = [];
      for (let i = 0; i < layers.length; i++) {
        const l = layers[i];
        status(`Stems ${i + 1}/${layers.length}`);
        const pcm = bufToPcm(await renderMix({ lead: 0, tail: 2.5, only: l.id }));
        // Encode at once: a 16-bit WAV is half the size of the float buffer it replaces.
        rendered.push({ id: l.id, name: displayLayerName(l), wav: encodeWav16(pcm.left, pcm.right, pcm.sampleRate) });
      }
      status("Master...");
      const mb = await renderMix({ lead: 0, tail: 2.5 });
      const mp = bufToPcm(mb);
      status("Packing ZIP...");
      const slug = fileSlug();
      const midiBytes = hasDraft() ? new Uint8Array(await midiBlob(ir).arrayBuffer()) : null;
      const zip = await exportStemsZip(ir, rendered, {
        master: { wav: encodeWav16(mp.left, mp.right, mp.sampleRate) },
        midiBytes, includeAls: hasDraft(), sampleRate: mp.sampleRate,
        midiFilename: `${slug}.mid`, alsFilename: `${slug}.als`,
      });
      const name = `${slug}-stems.zip`;
      download(new Blob([zip], { type: "application/zip" }), name);
      const ms = performance.now() - t0;
      lastExport = { bytes: zip.length, seconds: mb.duration, name, format: "zip", renderMs: Math.round(ms), encodeMs: 0 };
      hooks.toast(`Exported ${name} (${(ms / 1000).toFixed(1)}s)`);
      return name;
    });
  }

  // The looped section (or the whole song) as a loop whose reverb and delay tails wrap into bar 1, so it repeats seamlessly.
  async function exportSeamlessLoop() {
    if (!canWav()) throw new Error("Nothing audible to loop yet");
    const sec = loopId ? sectionSpans(ir).find((x) => x.id === loopId) : null;
    const range = sec ? { start: sec.start, end: sec.end } : { start: 0, end: timelineBeats(ir) };
    return withExport("Loop...", async (status) => {
      const t0 = performance.now();
      const buf = await renderMix({ lead: 0, tail: 3, range, onProgress: (p) => status(p < 0.99 ? `Loop ${Math.round(p * 100)}%` : "Wrapping...") });
      const { left, right, sampleRate } = bufToPcm(buf);
      const N = Math.min(left.length, Math.round((((range.end - range.start) * 60) / ir.bpm) * sampleRate));
      // Two passes back to back: pass 1's tail rings on into pass 2, exactly as it does when the loop repeats.
      const twoPasses = () => {
        const L2 = new Float32Array(N * 2), R2 = new Float32Array(N * 2);
        L2.set(left.subarray(0, N), 0); R2.set(right.subarray(0, N), 0);
        L2.set(left.subarray(0, N), N); R2.set(right.subarray(0, N), N);
        const tail = Math.min(left.length - N, N);
        for (let i = 0; i < tail; i++) { L2[N + i] += left[N + i]; R2[N + i] += right[N + i]; }
        return { left: L2, right: R2, sampleRate };
      };
      const loop = makeSeamlessLoopPcm(twoPasses, N, { sampleRate, crossfadeMs: 4 });
      const wav = encodeWav16(loop.left, loop.right, loop.sampleRate);
      const name = `${fileSlug()}-loop.wav`;
      download(new Blob([wav], { type: "audio/wav" }), name);
      lastExport = { bytes: wav.length, seconds: N / sampleRate, name, format: "wav", renderMs: Math.round(performance.now() - t0), encodeMs: 0 };
      hooks.toast(`Exported ${name}${sec ? ` (${sec.name})` : ""}`);
      return name;
    });
  }

  async function exportAbletonAls() {
    if (!hasDraft()) throw new Error("No note or drum layers for Ableton");
    const bytes = await exportAbletonAlsBytes(ir);
    const name = `${fileSlug()}.als`;
    download(new Blob([bytes], { type: "application/octet-stream" }), name);
    lastExport = { bytes: bytes.length, seconds: songSeconds(ir), name, format: "als", renderMs: 0, encodeMs: 0 };
    hooks.toast(`Exported ${name}`);
    return name;
  }

  // ---------- Focus Selection: click a channel name to scope the Producer to it; Shift or Alt-click a section
  const focusCopy = () => (focus ? { ...focus } : null);
  function syncFocusUi() {
    if (ir.layers.length) renderTiles();
    for (const b of $("vv-secs")?.children || []) b.classList.toggle("is-focused", Boolean(focus?.sectionId) && b.dataset.secId === focus.sectionId);
  }
  function setFocus(f) {
    let next = null;
    if (f && typeof f === "object") {
      const l = f.layerId ? ir.layers.find((x) => x.id === f.layerId) : f.layer ? findLayer(f.layer) : null;
      const s = f.sectionId ? sectionSpans(ir).find((x) => x.id === f.sectionId) : f.section ? findSection(ir, f.section) : null;
      if (f.layer && !l) throw new Error(`No layer "${f.layer}" in this project`);
      if (f.section && !s) throw new Error(`No section "${f.section}"`);
      if (l || s) next = { layerId: l?.id || null, layerName: l ? displayLayerName(l) : null, sectionId: s?.id || null, sectionName: s?.name || null };
    }
    focus = next;
    syncFocusUi();
    hooks.onFocusChange?.(focusCopy());
    return focusCopy();
  }
  const clearFocus = () => setFocus(null);
  function toggleLayerFocus(id) {
    const sid = focus?.sectionId || null;
    setFocus(focus?.layerId === id ? (sid ? { sectionId: sid } : null) : { layerId: id, sectionId: sid });
  }
  function toggleSectionFocus(id) {
    const lid = focus?.layerId || null;
    setFocus(focus?.sectionId === id ? (lid ? { layerId: lid } : null) : { layerId: lid, sectionId: id });
  }
  // After an edit: a focused layer or section that no longer exists drops out of the focus.
  function pruneFocus() {
    if (!focus) return;
    const l = focus.layerId ? ir.layers.find((x) => x.id === focus.layerId) : null;
    const s = focus.sectionId ? sectionSpans(ir).find((x) => x.id === focus.sectionId) : null;
    if (Boolean(l) === Boolean(focus.layerId) && Boolean(s) === Boolean(focus.sectionId)) return;
    focus = l || s ? { layerId: l?.id || null, layerName: l ? displayLayerName(l) : null, sectionId: s?.id || null, sectionName: s?.name || null } : null;
    hooks.onFocusChange?.(focusCopy());
  }
  // The Producer's "Discard" after a listen pass: back to the version before its change.
  function discardVersion(prevV, curV = null) {
    leaveAb();
    if (curV && history.version !== curV) throw new Error(`Now on ${history.version || "a draft"}, not ${curV}`);
    prevV ||= history.commitOf(curV || history.version)?.parent || null;
    const c = prevV ? history.commitOf(prevV) : null;
    if (!c) throw new Error(prevV ? `No version ${prevV}` : "Nothing to discard");
    checkout(history.branches.includes(c.branch) ? c.branch : history.branch, prevV);
    return `Back to ${prevV}`;
  }

  // ---------- Live spectrum: a passive analyser on the master output (no output connection, gain untouched)
  function ensureAnalyser() {
    if (analyser) return analyser;
    const ctx = sound.ensure?.();
    const tap = sound.master?.safety || sound.master?.limiter;
    if (!ctx || !tap || typeof ctx.createAnalyser !== "function") return null;
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.72;
    tap.connect(analyser);
    const cv = $("dsp-spectrum");
    if (cv) {
      spectrum = createSpectrumAnalyzer(analyser, cv, { bars: 24 });
      spectrum.start();
      // The strip gives the canvas whatever room the sliders leave; too narrow to read, it steps aside.
      new ResizeObserver(() => { cv.style.visibility = cv.clientWidth < 48 ? "hidden" : ""; spectrum.resize(); }).observe(cv);
    }
    return analyser;
  }

  // ---------- Context preview: a short phrase on the chosen sound in the song's own key and tempo
  function previewInstrumentInContext(instId, { layerId = null, bars = 2, drumKit = null } = {}) {
    const layer = layerId ? ir.layers.find((x) => x.id === layerId) || null : null;
    const drums = layer ? isDrums(layer) : instId === "drums" || Boolean(drumKit);
    const kit = drums ? drumKit || layer?.drumKit || "lofi" : null;
    const inst = drums ? "drums" : normalizeInstrument(instId || layer?.instrument || "piano");
    const pv = buildContextPreviewNotes(ir, {
      instrument: inst, role: layer?.role, bars,
      ...(drums ? { drumKit: kit } : {}),
      layer: layer ? { role: layer.role, instrument: inst, drumKit: kit } : null,
    });
    engine.ensure(); sound.resume(); sound.preload().catch(() => {});
    const ctx = engine.ctx, spb = 60 / (pv.bpm || ir.bpm || 120), t0 = ctx.currentTime + 0.06;
    if (pv.kind === "drums") {
      preloadKits(ctx, new Set([pv.drumKit]));
      const ch = engine.drums.channel(pv.drumKit, Math.max(0.3, layer?.volume ?? 0.8));
      for (const h of pv.drumHits) engine.drums.trigger(ch, h.drum, t0 + (h.step / 4) * spb, h.vel, { piece: layer?.drumPieces?.[h.drum] || null, ratchet: 1, stepSec: spb / 4 });
      setTimeout(() => engine.drums.disconnect(ch), (pv.durationSec + 1.5) * 1000);
    } else {
      engine.syncChannels();
      const out = layerId ? engine.channels.get(layerId)?.strip?.input || null : null;
      const eff = effectiveLayerFx(pv.instrument, layer?.fx);
      for (const n of pv.notes) sound.note(n.pitch, t0 + n.start * spb, Math.max(0.05, n.dur * spb * 0.96), n.vel / 127, pv.instrument, out, { sustain: eff.sustain, synth: layer?.synth || null });
    }
    return pv;
  }
  // Spacebar while the layer popover is open: hear that layer's sound in context.
  function previewOpenLayer() {
    const l = fxPop ? ir.layers.find((x) => x.id === fxPop.layerId) : null;
    if (!l || isStem(l)) return false;
    previewInstrumentInContext(isDrums(l) ? "drums" : l.instrument, { layerId: l.id, drumKit: isDrums(l) ? l.drumKit : null });
    return true;
  }

  // ---------- FX chains on a layer (the Producer's apply_fx_chain; locked parameters stay)
  function applyLayerFxChain(ref, chainId, scope = "all") {
    const l = findLayer(ref);
    if (!l) throw new Error(`No layer "${ref}" in this project`);
    if (isStem(l) || isDrums(l)) throw new Error(`${l.name} has no FX rack`);
    const chain = FX_CHAIN_MAP[String(chainId || "").trim()];
    if (!chain) throw new Error(`Unknown FX chain "${chainId}"`);
    const sc = String(scope || "all").trim().toLowerCase();
    const res = applyChainToLayer(l, chain.id, { scope: sc });
    editLayer(l.id, (x) => { x.fx = normalizeFx(res.fx); }, `${l.name}: ${chain.name}`);
    refreshFxPop();
    return `${l.name} on ${chain.name}${sc !== "all" ? ` (${sc.replace("_only", "")})` : ""}`;
  }

  // ---------- Atmosphere: the XY mood pad and its three macros drive the master bus (warmth, space, glue)
  const ATMO_BUS_KEYS = ["warmth", "space", "glue"];
  const ORBIT_MODES = ["still", "breathe", "orbit", "drift"];
  const unit = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(+v) ? null : Math.max(0, Math.min(1, +v)));
  const defaultAtmo = () => { const a = xyToAtmosphere(0.5, 0.5); return { x: 0.5, y: 0.5, tension: a.tension, scatter: a.scatter, diffuse: a.diffuse }; };
  // The song bus with the previous Atmosphere deltas taken out and the new ones put in, so moves never pile up.
  function atmosphereBus(song, atmo) {
    const prev = song.atmosphere ? computeAtmosphereDsp(song.atmosphere).busDeltas : null;
    const next = computeAtmosphereDsp(atmo).busDeltas;
    const bus = { ...normalizeBus(song.bus) };
    for (const k of ATMO_BUS_KEYS) bus[k] = Math.round(Math.max(0, Math.min(100, (bus[k] ?? 0) - (prev?.[k] || 0) + (next[k] || 0))));
    return normalizeBus(bus);
  }
  function resolveAtmosphere(p = {}) {
    const cur = ir.atmosphere || defaultAtmo();
    const px = unit(p.x), py = unit(p.y);
    const x = px ?? cur.x, y = py ?? cur.y;
    const base = px != null || py != null ? xyToAtmosphere(x, y) : cur;
    const out = { x, y, tension: unit(p.tension) ?? base.tension, scatter: unit(p.scatter) ?? base.scatter, diffuse: unit(p.diffuse) ?? base.diffuse };
    let orbit = p.orbit === undefined ? cur.orbit : p.orbit;
    if (orbit === true) orbit = "orbit";
    if (orbit === false || orbit === null) orbit = "still";
    if (typeof orbit === "string" && ORBIT_MODES.includes(orbit.toLowerCase())) out.orbit = orbit.toLowerCase();
    else if (orbit && typeof orbit === "object" && ORBIT_MODES.includes(orbit.mode)) out.orbit = { mode: orbit.mode, speed: Math.max(0, Math.min(4, +orbit.speed || 0.25)) };
    return out;
  }
  const moodLabel = (a) => ATMOSPHERE_CORNERS[xyToAtmosphere(a.x, a.y).dominant]?.label || "Atmosphere";
  function setAtmosphere(p = {}) {
    leaveAb();
    if (!ir.layers.length) throw new Error("Add something to Vibe first");
    const atmo = resolveAtmosphere(p);
    const bus = atmosphereBus(ir, atmo);
    atmoLive = null;
    const label = `Atmosphere ${moodLabel(atmo)}`;
    setWorking({ ...ir, bus, atmosphere: atmo }, { commit: label });
    syncOrbit();
    lab?.syncAtmosphere();
    return label;
  }
  function previewAtmosphere(p) {
    atmoLive = atmosphereBus(ir, resolveAtmosphere(p));
    sound.ensure(); sound.setBus(atmoLive);
  }
  // Breathe / Orbit / Drift: the pad moves around its set point and the bus follows, live (nothing is committed).
  let orbitRaf = 0, orbitT0 = 0, orbitLastBus = 0, atmoDragging = false;
  const orbitMode = () => { const o = ir.atmosphere?.orbit; return (typeof o === "string" ? o : o?.mode) || "still"; };
  function stopOrbit() {
    if (orbitRaf) cancelAnimationFrame(orbitRaf);
    orbitRaf = 0;
    if (atmoLive && !atmoDragging) { atmoLive = null; sound.setBus(ir.bus); }
    lab?.syncAtmosphere();
  }
  function syncOrbit() {
    if (orbitMode() === "still" || !ir.atmosphere) { stopOrbit(); return; }
    if (orbitRaf) return;
    orbitT0 = performance.now();
    const frame = (now) => {
      const a = ir.atmosphere, mode = orbitMode();
      if (!a || mode === "still") { orbitRaf = 0; stopOrbit(); return; }
      const speed = typeof a.orbit === "object" ? a.orbit.speed : mode === "orbit" ? 0.1 : 0.07;
      const st = stepOrbit((now - orbitT0) / 1000, mode, speed, { centerX: a.x, centerY: a.y, radius: 0.2 });
      if (!atmoDragging) {
        lab?.showPuck(st.x, st.y, true);
        if (now - orbitLastBus > 90) {
          orbitLastBus = now;
          // The macros the user set move by the same amount the orbit moves the pad's own reading.
          const c = xyToAtmosphere(a.x, a.y), cl = (v) => Math.max(0, Math.min(1, v));
          atmoLive = atmosphereBus(ir, { x: st.x, y: st.y, tension: cl(a.tension + st.tension - c.tension), scatter: cl(a.scatter + st.scatter - c.scatter), diffuse: cl(a.diffuse + st.diffuse - c.diffuse) });
          if (sound.master) sound.setBus(atmoLive);
        }
      }
      orbitRaf = requestAnimationFrame(frame);
    };
    orbitRaf = requestAnimationFrame(frame);
  }

  // ---------- Scoped Mutate: one click, one new version (A/B or undo at once)
  const MUTATE_SCOPES = { sounds_only: "Swap Sounds", variation: "Subtle Variation", controls_only: "Remix Balance" };
  function mutateSong(scope = "variation", seed = null) {
    leaveAb();
    if (!ir.layers.length) throw new Error("Add something to Vibe first");
    const key = String(scope || "variation").trim().toLowerCase();
    if (!MUTATE_SCOPES[key]) throw new Error("scope must be sounds_only, variation or controls_only");
    const res = mutateSongScoped(ir, key, seed ?? ((Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0));
    if (!res.changes.length) throw new Error(res.skipped.length ? "Every layer is locked" : "Nothing to change");
    const c = setWorking(res.ir, { commit: MUTATE_SCOPES[key] });
    refreshFxPop();
    return `${MUTATE_SCOPES[key]}: ${res.changes.length} ${res.changes.length === 1 ? "change" : "changes"}${c?.v ? ` (${c.v})` : ""}`;
  }

  // ---------- Ear-Candy: procedural transitions, impacts and ambience beds as audio layers
  const keyMidiOf = () => 60 + (parseKey(ir.key).rootPc || 0);
  const liveCandyUrls = new Set();  // blob URLs made in this page session
  const candyUrlCache = new Map();  // recipe -> blob URL
  function earCandyPcm(candy, totalSec = null) {
    const pcm = renderEarCandyPcm(candy.id, { sampleRate: SR, durationSec: candy.durationSec, seed: candy.seed, keyMidi: keyMidiOf(), bpm: ir.bpm });
    if (!candy.seamless || !totalSec || totalSec <= pcm.durationSec + 0.01) return pcm;
    // A seamless bed tiles end to end across the span, with soft fades at the outer edges only.
    const n = Math.round(totalSec * pcm.sampleRate), len = pcm.left.length;
    const L = new Float32Array(n), R = new Float32Array(n);
    for (let i = 0; i < n; i++) { L[i] = pcm.left[i % len]; R[i] = pcm.right[i % len]; }
    const fade = Math.min(Math.round(0.8 * pcm.sampleRate), n >> 2);
    for (let i = 0; i < fade; i++) { const g = i / fade; L[i] *= g; R[i] *= g; L[n - 1 - i] *= g; R[n - 1 - i] *= g; }
    return { ...pcm, left: L, right: R, durationSec: n / pcm.sampleRate };
  }
  function earCandyUrl(candy, totalSec = null) {
    const key = JSON.stringify([candy.id, candy.seed, candy.durationSec, candy.seamless, totalSec ? Math.round(totalSec * 100) : 0]);
    const hit = candyUrlCache.get(key);
    if (hit) return hit;
    const pcm = earCandyPcm(candy, totalSec);
    const url = URL.createObjectURL(new Blob([encodeWav16(pcm.left, pcm.right, pcm.sampleRate)], { type: "audio/wav" }));
    const out = { url, durationSec: pcm.durationSec };
    liveCandyUrls.add(url); candyUrlCache.set(key, out);
    return out;
  }
  // Blob URLs die with the page: an ear-candy layer keeps its recipe and renders again on load.
  function reviveEarCandy() {
    let changed = false;
    for (const l of ir.layers) {
      if (!isStem(l) || !l.earCandy || !EAR_CANDY_MAP[l.earCandy.id] || liveCandyUrls.has(l.stemUrl)) continue;
      try {
        l.stemUrl = earCandyUrl(l.earCandy, l.earCandy.seamless ? l.duration : null).url;
        changed = true;
      } catch {}
    }
    if (changed) engine.setSong(ir);
  }
  async function addEarCandy({ id, section = null, atBar = null, duration = null, volume = null } = {}) {
    leaveAb();
    const spec = EAR_CANDY_MAP[String(id || "").trim()];
    if (!spec) throw new Error(`Unknown ear candy "${id}"`);
    if (!ir.layers.length) throw new Error("Add something to Vibe first");
    const spb = 60 / ir.bpm, bpb = meterBeats(ir.meter), total = timelineBeats(ir);
    const wholeSong = section != null && String(section).trim().toLowerCase() === "all";
    const sec = section != null && !wholeSong ? findSection(ir, section) : null;
    if (section != null && !wholeSong && !sec) throw new Error(`No section "${section}"`);
    const spans = sectionSpans(ir);
    const hasBar = Number.isFinite(+atBar) && atBar !== null && atBar !== "";
    // Where it lands: a bar, a section, else the whole song for a bed and the first section change for a hit.
    const atBeat = hasBar ? Math.min(total, (Math.max(1, +atBar) - 1) * bpb) : sec ? sec.start : spec.seamless || wholeSong ? 0 : spans[1]?.start ?? 0;
    const durationSec = Number.isFinite(+duration) && +duration > 0 ? Math.min(30, +duration) : spec.defaultDur;
    let offsetSec = atBeat * spb, totalSec = null;
    if (spec.seamless) {
      const spanBeats = sec ? sec.end - sec.start : total - atBeat;
      totalSec = Math.max(durationSec, spanBeats * spb);
    } else if (spec.group === "transitions" && spec.id !== "sub_drop") {
      offsetSec -= durationSec * 0.88; // a riser or reverse peaks on the downbeat it leads into
    }
    offsetSec = Math.max(0, offsetSec);
    const candy = { id: spec.id, seed: Math.floor(Math.random() * 1e9), atBeat, durationSec, seamless: spec.seamless };
    const { url, durationSec: len } = earCandyUrl(candy, totalSec);
    const next = structuredClone(ir);
    const taken = new Set(next.layers.map((l) => l.id));
    let lid = `fx-${spec.id.replace(/_/g, "-")}`;
    for (let n = 2; taken.has(lid); n++) lid = `fx-${spec.id.replace(/_/g, "-")}-${n}`;
    const vol = unit(volume) ?? (spec.seamless ? 0.42 : 0.72);
    next.layers.push({ sourceMode: "stem", stemUrl: url, stemName: spec.name, kind: "lego", id: lid, name: spec.name, offsetSec, duration: len, volume: vol, earCandy: candy });
    if (next.mixSource === "draft") next.mixSource = "all";
    const where = sec ? ` at ${sec.name}` : hasBar ? ` at bar ${Math.max(1, Math.round(+atBar))}` : "";
    const c = setWorking(next, { commit: `+ ${spec.name}${where}` });
    await loadStems([url]);
    return `Added ${spec.name}${where}${c?.v ? ` (${c.v})` : ""}`;
  }
  let candyPreview = null;
  function playEarCandy(id) {
    const ctx = engine.ensure(); sound.resume();
    try { candyPreview?.stop(); } catch {}
    const src = ctx.createBufferSource();
    src.buffer = renderEarCandyAudioBuffer(ctx, id, { keyMidi: keyMidiOf(), bpm: ir.bpm, seed: 1 });
    const g = ctx.createGain(); g.gain.value = 0.8;
    src.connect(g).connect(sound.comp || ctx.destination);
    src.start(ctx.currentTime + 0.02);
    candyPreview = src;
  }

  // ---------- Sample Crate: drop a loop, slice it on its transients, audition, map the strongest hits into the Drum Rack
  let crate = null; // { name, buffer, slices }
  let crateSrc = null;
  async function loadCrate(file) {
    if (!file) return null;
    if (file.size > 60 * 1024 * 1024) throw new Error("That file is too large for the crate");
    const ctx = engine.ensure();
    const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
    const left = buffer.getChannelData(0), right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
    const slices = sliceAudioTransients({ left, right }, buffer.sampleRate, { maxSlices: 16 });
    if (!slices.length) throw new Error("No hits found in that file");
    crate = { name: file.name, buffer, slices };
    return crate;
  }
  function playCrateSlice(i) {
    const s = crate?.slices[i]; if (!s) return;
    const ctx = engine.ensure(); sound.resume();
    try { crateSrc?.stop(); } catch {}
    const src = ctx.createBufferSource(); src.buffer = crate.buffer;
    src.connect(sound.comp || ctx.destination);
    src.start(ctx.currentTime + 0.01, s.startSec, Math.max(0.03, Math.min(2, s.endSec - s.startSec)));
    crateSrc = src;
  }
  function sliceFile(s, voice) {
    const b = crate.buffer, sr = b.sampleRate;
    const L0 = b.getChannelData(0), R0 = b.numberOfChannels > 1 ? b.getChannelData(1) : L0;
    const end = Math.min(s.endSample, s.startSample + Math.round(1.5 * sr));
    const n = Math.max(32, end - s.startSample);
    const L = L0.slice(s.startSample, s.startSample + n), R = R0.slice(s.startSample, s.startSample + n);
    const fade = Math.min(Math.round(0.012 * sr), n >> 1);
    for (let i = 0; i < fade; i++) { const g = i / fade; L[n - 1 - i] *= g; R[n - 1 - i] *= g; }
    const base = crate.name.replace(/\.[^.]+$/, "").slice(0, 40) || "crate";
    return new File([encodeWav16(L, R, sr)], `${base}-${s.index + 1}-${voice}.wav`, { type: "audio/wav", lastModified: Date.now() + s.index });
  }
  // The loudest slices, ordered dark to bright, take kick, tom, snare, clap, open hat and closed hat in turn.
  async function crateToDrumRack() {
    if (!crate) throw new Error("Drop a loop into the crate first");
    const target = ir.layers.find((x) => x.id === rackLayerId && isDrums(x))
      || (focus?.layerId && ir.layers.find((x) => x.id === focus.layerId && isDrums(x)))
      || ir.layers.find((x) => isDrums(x) && !x.locked);
    if (!target) throw new Error("Add a drum layer first");
    if (target.locked) throw new Error(`${target.name} is locked`);
    const voices = ["kick", "tom", "snare", "clap", "oh", "ch"];
    const top = [...crate.slices].sort((a, b) => b.peakDb - a.peakDb).slice(0, voices.length).sort((a, b) => a.brightness - b.brightness);
    const picks = top.map((s, i) => ({ s, voice: voices[top.length === 1 ? 0 : Math.round((i * (voices.length - 1)) / (top.length - 1))] }));
    const ids = [];
    for (const { s, voice } of picks) ids.push({ voice, id: await loadDrumSample(voice, sliceFile(s, voice)) });
    editLayer(target.id, (x) => {
      const pieces = { ...(x.drumPieces || {}) };
      for (const { voice, id } of ids) pieces[voice] = { ...(pieces[voice] || {}), customSampleId: id };
      x.drumPieces = pieces;
    }, `Crate: ${ids.length} hits into ${target.name}`);
    return `Loaded ${ids.length} crate hits into ${target.name}`;
  }

  // ---------- Sound Lab popover (#lab-pop): Atmosphere | Mutate | Ear-Candy | Crate
  const labPop = $("lab-pop");
  let labTab = "atmosphere";
  let lab = null; // { syncAtmosphere, showPuck } once built
  const LAB_TABS = [["atmosphere", "Atmosphere"], ["mutate", "Mutate"], ["candy", "Ear-Candy"], ["crate", "Crate"]];
  const GROUP_LABEL = { transitions: "Transitions", impacts: "Impacts", ambience: "Ambience" };
  const labRun = (fn) => Promise.resolve().then(fn).then((t) => { if (t) hooks.toast(t); }, (e) => hooks.toast(String(e?.message || e)));

  function buildLab() {
    const tabs = el("div", "lab-tabs"); tabs.setAttribute("role", "tablist");
    const panels = {};
    for (const [id, label] of LAB_TABS) {
      const b = btn("lab-tab", label, () => selectLab(id));
      b.dataset.tab = id; b.setAttribute("role", "tab");
      tabs.append(b);
      panels[id] = el("div", `lab-panel lab-${id}`); panels[id].setAttribute("role", "tabpanel");
    }
    labPop.replaceChildren(tabs, ...Object.values(panels));

    // Atmosphere: XY pad, three macros, motion.
    const pad = el("div", "xy-pad"); pad.setAttribute("role", "slider"); pad.tabIndex = 0;
    pad.setAttribute("aria-label", "Atmosphere");
    for (const [cls, c] of [["tl", "dreamy"], ["tr", "explosive"], ["bl", "intimate"], ["br", "driving"]]) {
      const k = el("span", `xy-corner ${cls}`, ATMOSPHERE_CORNERS[c].label);
      k.dataset.tip = ATMOSPHERE_CORNERS[c].summary;
      pad.append(k);
    }
    const puck = el("span", "xy-puck");
    pad.append(puck);
    const showPuck = (x, y, moving = false) => {
      puck.style.left = `${x * 100}%`; puck.style.top = `${(1 - y) * 100}%`;
      puck.classList.toggle("is-moving", moving);
    };
    const at = (e) => { const r = pad.getBoundingClientRect(); return { x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), y: Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height)) }; };
    let dragXY = null;
    pad.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (!ir.layers.length) { hooks.toast("Add something to Vibe first"); return; }
      pad.setPointerCapture(e.pointerId); atmoDragging = true;
      dragXY = at(e); showPuck(dragXY.x, dragXY.y); previewAtmosphere(dragXY); syncMacros(resolveAtmosphere(dragXY));
    });
    pad.addEventListener("pointermove", (e) => {
      if (!dragXY) return;
      dragXY = at(e); showPuck(dragXY.x, dragXY.y); previewAtmosphere(dragXY); syncMacros(resolveAtmosphere(dragXY));
    });
    const endDrag = (e) => {
      if (!dragXY) return;
      const p = dragXY; dragXY = null; atmoDragging = false;
      if (e.type === "pointercancel") { atmoLive = null; sound.setBus(ir.bus); syncAtmosphere(); return; }
      labRun(() => setAtmosphere(p));
    };
    pad.addEventListener("pointerup", endDrag);
    pad.addEventListener("pointercancel", endDrag);
    pad.addEventListener("keydown", (e) => {
      const d = { ArrowLeft: [-0.05, 0], ArrowRight: [0.05, 0], ArrowUp: [0, 0.05], ArrowDown: [0, -0.05] }[e.key];
      if (!d || !ir.layers.length) return;
      e.preventDefault();
      const a = ir.atmosphere || defaultAtmo();
      labRun(() => { setAtmosphere({ x: a.x + d[0], y: a.y + d[1] }); });
    });
    const macroRows = {};
    const macros = el("div", "lab-macros");
    for (const [k, label, tip] of [["tension", "Tension", "Brightness, drive and glue"], ["scatter", "Scatter", "Width, echo and motion"], ["diffuse", "Diffuse", "Reverb and haze"]]) {
      const row = el("label", "prk-row lab-row"); row.dataset.tip = tip;
      const inp = el("input"); inp.type = "range"; inp.min = "0"; inp.max = "100"; inp.step = "1"; inp.setAttribute("aria-label", label);
      const out = el("output", "", "");
      inp.oninput = () => {
        const v = Number(inp.value);
        inp.style.setProperty("--v", `${v}%`); out.textContent = String(v);
        if (ir.layers.length) { atmoDragging = true; previewAtmosphere({ [k]: v / 100 }); }
      };
      inp.onchange = () => { atmoDragging = false; labRun(() => setAtmosphere({ [k]: Number(inp.value) / 100 })); };
      row.append(el("span", "", label), inp, out);
      macroRows[k] = { inp, out };
      macros.append(row);
    }
    const syncMacros = (a) => {
      for (const [k, { inp, out }] of Object.entries(macroRows)) {
        if (document.activeElement === inp && atmoDragging) continue;
        const v = Math.round((a[k] ?? 0.5) * 100);
        inp.value = String(v); inp.style.setProperty("--v", `${v}%`); out.textContent = String(v);
      }
    };
    const motion = el("div", "prk-pills lab-motion");
    const motionBtns = [["still", "Still"], ["breathe", "Breathe"], ["orbit", "Orbit"]].map(([m, label]) => {
      const b = btn("prk-pill", label, () => labRun(() => setAtmosphere({ orbit: m })));
      b.dataset.v = m; motion.append(b); return b;
    });
    const motionRow = el("div", "lab-motion-row");
    motionRow.append(el("span", "lab-k", "Motion"), motion);
    panels.atmosphere.append(pad, macros, motionRow);
    function syncAtmosphere() {
      const a = ir.atmosphere || defaultAtmo();
      if (!orbitRaf && !dragXY) showPuck(a.x, a.y);
      syncMacros(a);
      const m = orbitMode();
      for (const b of motionBtns) b.setAttribute("aria-pressed", String(b.dataset.v === m));
      pad.classList.toggle("is-empty", !ir.layers.length);
    }

    // Mutate: three one-click variations.
    const grid = el("div", "lab-mutate-grid");
    for (const [scope, title, tip, glyph] of [
      ["sounds_only", "Swap Sounds", "New instruments and kits, same notes", "M4 8h12l-3-3M16 12H4l3 3"],
      ["variation", "Subtle Variation", "Small note and groove changes, same feel", "M3 12c3-6 5 6 8 0s5 6 6 0"],
      ["controls_only", "Remix Balance", "New levels, pans and FX, same parts", "M5 4v12M10 4v12M15 4v12M3 7h4M8 13h4M13 9h4"],
    ]) {
      const b = btn("lab-card", "", () => labRun(() => mutateSong(scope)));
      b.innerHTML = `<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="${glyph}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
      b.append(el("b", "", title));
      b.dataset.tip = tip;
      grid.append(b);
    }
    panels.mutate.append(grid);

    // Ear-Candy: where it lands, then 18 designs in three groups.
    const whereRow = el("div", "lab-motion-row");
    const where = el("select", "prk-select ec-where"); where.setAttribute("aria-label", "Where ear candy lands");
    whereRow.append(el("span", "lab-k", "Where"), where);
    const list = el("div", "ec-list");
    for (const g of EAR_CANDY_GROUPS) {
      list.append(el("div", "ec-head", GROUP_LABEL[g] || titleCase(g)));
      for (const d of EAR_CANDY_CATALOG.filter((x) => x.group === g)) {
        const row = el("div", "ec-row");
        const name = el("span", "ec-name", d.name); name.dataset.tip = d.summary;
        const play = btn("ec-play", "", () => { try { playEarCandy(d.id); } catch (e) { hooks.toast(String(e?.message || e)); } });
        play.innerHTML = ICON.play; play.setAttribute("aria-label", `Play ${d.name}`);
        const add = btn("ec-add", "+ Add", () => labRun(() => addEarCandy({ id: d.id, section: where.value || null })));
        add.setAttribute("aria-label", `Add ${d.name}`);
        row.append(play, name, add);
        list.append(row);
      }
    }
    panels.candy.append(whereRow, list);
    const syncWhere = () => {
      const keep = where.options.length ? where.value : focus?.sectionId || "";
      where.replaceChildren(new Option("Auto", ""), new Option("Whole song", "all"));
      for (const s of sectionSpans(ir)) where.append(new Option(s.name, s.id));
      where.value = [...where.options].some((o) => o.value === keep) ? keep : "";
    };

    // Crate: drop or pick, waveform with slice markers, 16 pads, load into the Drum Rack.
    const drop = el("label", "crate-drop");
    const file = el("input"); file.type = "file"; file.accept = "audio/*,.wav,.mp3,.flac,.ogg,.aif,.aiff"; file.hidden = true;
    const dropText = el("span", "", "Drop a loop or choose a file");
    drop.append(file, dropText);
    const wave = el("canvas", "crate-wave"); wave.height = 56;
    const pads = el("div", "crate-pads");
    const crateFoot = el("div", "crate-foot");
    const crateName = el("span", "crate-name", "");
    const toRack = btn("btn primary crate-load", "Load to Drum Rack", () => labRun(() => crateToDrumRack()));
    crateFoot.append(crateName, toRack);
    panels.crate.append(drop, wave, pads, crateFoot);
    const ingest = (f) => {
      if (!f) return;
      dropText.textContent = "Slicing...";
      labRun(async () => { await loadCrate(f); syncCrate(); return null; }).finally(() => { dropText.textContent = crate ? "Drop another loop" : "Drop a loop or choose a file"; });
    };
    file.onchange = () => { ingest(file.files?.[0]); file.value = ""; };
    drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("is-over"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("is-over"));
    drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("is-over"); ingest(e.dataTransfer?.files?.[0]); });
    function syncCrate() {
      const has = Boolean(crate);
      wave.hidden = pads.hidden = crateFoot.hidden = !has;
      drop.classList.toggle("is-loaded", has);
      if (!has) return;
      crateName.textContent = crate.name;
      pads.replaceChildren(...Array.from({ length: 16 }, (_, i) => {
        const b = btn("crate-pad", String(i + 1), () => playCrateSlice(i));
        b.disabled = i >= crate.slices.length;
        return b;
      }));
      requestAnimationFrame(drawCrate);
    }
    function drawCrate() {
      if (!crate || wave.hidden) return;
      const dpr = Math.min(2, devicePixelRatio || 1), w = Math.max(1, wave.clientWidth), h = 56;
      wave.width = Math.round(w * dpr); wave.height = Math.round(h * dpr);
      const x = wave.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
      const data = crate.buffer.getChannelData(0), step = Math.max(1, Math.floor(data.length / w));
      x.fillStyle = cssVar("--text3");
      for (let px = 0; px < w; px++) {
        let mn = 0, mx = 0;
        for (let i = px * step, e = Math.min(data.length, i + step); i < e; i++) { const v = data[i]; if (v < mn) mn = v; else if (v > mx) mx = v; }
        x.fillRect(px, h / 2 - mx * h * 0.46, 1, Math.max(1, (mx - mn) * h * 0.46));
      }
      x.fillStyle = cssVar("--layer-1");
      for (const s of crate.slices) x.fillRect(Math.round((s.startSample / data.length) * w), 0, 1.5, h);
    }
    syncCrate();

    function selectLab(id) {
      labTab = id;
      for (const b of tabs.children) { const on = b.dataset.tab === id; b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; }
      for (const [k, p] of Object.entries(panels)) p.hidden = k !== id;
      if (id === "atmosphere") syncAtmosphere();
      if (id === "candy") syncWhere();
      if (id === "crate") requestAnimationFrame(drawCrate);
      if (labPop.matches(":popover-open")) placeLab();
    }
    return { selectLab, syncAtmosphere, showPuck, syncWhere };
  }
  let labAnchor = null;
  function placeLab() {
    const a = labAnchor?.isConnected ? labAnchor : $("vv-lab");
    if (!a) return;
    const r = a.getBoundingClientRect(), w = labPop.offsetWidth || 340, h = labPop.offsetHeight || 400;
    labPop.style.left = `${Math.max(12, Math.min(r.right - w, innerWidth - w - 12))}px`;
    labPop.style.top = `${Math.max(12, Math.min(r.bottom + 6, innerHeight - h - 12))}px`;
  }
  function openLab(anchor = null, tab = null) {
    if (!labPop) return false;
    lab ||= buildLab();
    labAnchor = anchor;
    lab.selectLab(tab || labTab);
    try { labPop.showPopover(); } catch {}
    placeLab();
    return true;
  }

  // A click on the button that light-dismissed the popover closes it rather than opening it again.
  let labClosedAt = 0;
  labPop?.addEventListener("toggle", (e) => { if (e.newState === "closed") labClosedAt = performance.now(); });
  if ($("vv-lab")) $("vv-lab").onclick = (e) => { if (performance.now() - labClosedAt > 250) openLab(e.currentTarget); };

  // ---------- ACE-Step Lego (add a real audio layer) and Repaint (regenerate a time span), run on the Studio
  const JOBS_KEY = "studio.vibe.jobs";
  const roleLabel = (r) => String(r).split("_").map(titleCase).join(" ");
  const saveJobs = () => localStorage.setItem(JOBS_KEY, JSON.stringify([...jobs.values()].map(({ id, task, branch, startedAt, status, meta }) => ({ id, task, branch, startedAt, status, meta }))));
  const TASK_LABEL = { lego: "Audio layer", repaint: "Repaint", cover: "Cover" };
  const jobText = (j) => {
    const secs = Math.max(0, Math.round((Date.now() - j.startedAt) / 1000));
    const what = j.task === "lego" ? `Generating ${roleLabel(j.meta.role).toLowerCase()} layer` : j.task === "cover" ? "Making the cover" : `Repainting ${fmt(j.meta.start)}-${fmt(j.meta.end)}`;
    return `${j.status === "queued" ? "Queued" : what} · ${secs}s`;
  };
  const secOf = (beat) => (beat * 60) / ir.bpm;

  // What the Studio works from, best first: the newest Repaint, the split session, a finished render of this
  // version, and only then the current mix bounced to WAV in the browser.
  function audioSource() {
    const rep = [...ir.layers].reverse().find((l) => isStem(l) && l.kind === "repaint" && !l.muted && l.jobId);
    if (rep) return { body: { job_id: rep.jobId }, kind: "repaint", layerId: rep.id };
    const sid = ir.stemSet?.sessionId || ir.layers.find((l) => isStem(l) && l.kind === "stem")?.sessionId;
    if (sid) return { body: { session_id: sid }, kind: "stems" };
    const r = history.commitOf(history.version)?.renders?.find((x) => (hooks.trackItem(x.id)?.status || x.status) === "complete");
    if (r) return { body: { session_id: r.id }, kind: "render" };
    return { body: null, kind: "bounce" };
  }

  // Studio audio when the project has it; otherwise the mix is bounced in the browser and uploaded to the library
  // once, then reused for as long as the mix sounds the same (keyed by a hash of everything that shapes the bounce).
  const BACKING_KEY = "studio.vibe.backing";
  const backing = new Map((() => { try { return Object.entries(JSON.parse(localStorage.getItem(BACKING_KEY) || "{}")); } catch { return []; } })());
  const mixSignature = () => {
    const text = JSON.stringify(["zero-lead-v2", BACKING_RATE, 1, ir.bpm, ir.meter, ir.mixSource, ir.sections.map((x) => x.bars), ir.layers.map(({ name, promptPhrase, role, ...l }) => l), sound.settings]);
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(36);
  };
  const backingInFlight = new Map(); // signature -> upload promise, so two jobs on one mix share one upload
  // Lego only reads tempo, harmony and rhythm from its source, and the link to the Studio uploads at about 0.1 MB/s,
  // so the reference goes as 22.05 kHz mono: a quarter of the 48 kHz stereo bytes (24 s: 1.06 MB instead of 4.6 MB).
  const BACKING_RATE = 22050;
  async function referenceMix(buf) {
    const off = new OfflineAudioContext(1, Math.ceil(buf.duration * BACKING_RATE), BACKING_RATE);
    const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
    return off.startRendering();
  }
  async function bounceAndUpload(sig) {
    stemJob = { text: "Bouncing the mix..." }; renderRenderStatus();
    // Exact zero-lead, zero-tail bounce so generated Lego/Repaint audio aligns sample-for-sample at beat 0.
    const buf = await referenceMix(await renderMix({ lead: 0, tail: 0 }));
    stemJob = { text: "Uploading the mix..." }; renderRenderStatus();
    const up = await hooks.uploadAudio(new File([encodeWav(buf)], `${fileBase()} mix.wav`, { type: "audio/wav" }));
    if (!up?.id) throw new Error("The mix upload failed");
    const b = { sessionId: up.id, duration: +buf.duration.toFixed(2), version: history.version, at: Date.now() };
    backing.set(sig, b);
    const keep = [...backing.entries()].sort((x, y) => y[1].at - x[1].at).slice(0, 12);
    try { localStorage.setItem(BACKING_KEY, JSON.stringify(Object.fromEntries(keep))); } catch {}
    return b;
  }
  async function ensureBackingSession() {
    const src = audioSource();
    if (src.body) return src;
    const sig = mixSignature();
    let b = backing.get(sig);
    if (!b) {
      if (!backingInFlight.has(sig)) backingInFlight.set(sig, bounceAndUpload(sig).finally(() => backingInFlight.delete(sig)));
      b = await backingInFlight.get(sig);
    }
    return { body: { session_id: b.sessionId }, kind: "mix" };
  }

  // Only what can be done now: Render for a draft, the studio track once rendered, + Layer and Repaint over studio
  // audio, Export whenever something sounds. Nothing at all on an empty project.
  function renderActions() {
    const host = $("vb-studio"); host.replaceChildren();
    if (!ir.layers.length) return;
    const studio = ir.layers.some(isStem);
    const r = renderOf();
    // + Layer works over any project: studio audio as it is, notes bounced and uploaded once.
    if (caps.lego) host.append(btn("btn", "+ Layer", () => openLegoDialog()));
    if (studio) {
      if (caps.repaint) host.append(btn("btn", "Repaint", () => openRepaintDialog()));
    } else if (r?.status === "complete") {
      const b = btn("btn vb-track", "", () => hooks.playTrack(r.id)); b.innerHTML = ICON.play;
      b.append(el("span", "", "Studio Track"), el("span", "vb-track-len", fmt(r.seconds))); b.title = r.title || "";
      host.append(b);
      if (caps.stems && !stemJob) host.append(btn("btn", "Split Stems", () => openStems(r.id, { title: r.title, studioOnly: true })));
    } else if (!isStandalone(caps) && ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length)) {
      const b = btn("btn", "Render", () => (caps.stems ? renderToStems().catch((e) => hooks.toast(String(e.message || e))) : renderTrack())); b.id = "vb-render"; b.title = "Render full synced studio band on ACE Music and split into tracks";
      b.disabled = !ir.layers.some((l) => !l.muted && !isDrums(l) && !isStem(l) && l.notes.length) || (r && r.status !== "failed" && r.status !== "stopped");
      host.append(b);
    }
    // Studio audio only: Export is the WAV. With note layers it opens WAV, MIDI and ABC.
    if (hasDraft() || canWav()) {
      const e = btn("btn vb-export", "", (ev) => openExportMenu(ev.currentTarget)); e.id = "vb-export"; e.disabled = exporting;
      e.append(document.createTextNode(exporting ? (exportLabel || "Exporting...") : "Export")); e.insertAdjacentHTML("beforeend", ICON.chev);
      e.setAttribute("aria-haspopup", "menu");
      e.dataset.tip = "Export audio, video or MIDI"; e.dataset.tipPos = "center";
      host.append(e);
    }
  }

  // A small modal built on <dialog>; resolves with the submitted fields or null.
  function dialog(title, build, submitLabel) {
    return new Promise((resolve) => {
      const d = el("dialog", "vb-dialog");
      const form = el("form"); form.method = "dialog";
      form.append(el("h2", "", title));
      const read = build(form);
      const row = el("div", "vb-dialog-actions");
      const cancel = btn("btn", "Cancel", () => d.close("cancel"));
      const ok = el("button", "btn primary", submitLabel); ok.type = "submit"; ok.value = "ok";
      row.append(cancel, ok); form.append(row); d.append(form);
      form.onsubmit = (e) => { const v = read(); if (!v) { e.preventDefault(); return; } d._value = v; };
      d.onclose = () => { resolve(d.returnValue === "ok" ? d._value : null); d.remove(); };
      document.body.append(d); d.showModal();
      form.querySelector("textarea")?.focus();
    });
  }
  const field = (label, control) => { const f = el("label", "vb-field"); f.append(el("span", "", label), control); return f; };
  function rangeSelect(withFull) {
    const sel = el("select");
    if (withFull) sel.append(new Option("Full track", "full"));
    for (const sp of sectionSpans(ir)) sel.append(new Option(`${sp.name} · ${fmt(secOf(sp.start))}-${fmt(secOf(sp.end))}`, sp.id));
    const cur = loopId || sectionSpans(ir).find((sp) => engine.pos >= sp.start && engine.pos < sp.end)?.id;
    sel.value = loopId || (withFull ? "full" : cur || sel.options[0]?.value);
    return sel;
  }

  async function openLegoDialog(pre = {}) {
    const roles = caps.lego_roles || [];
    const v = await dialog("Add Audio Layer", (form) => {
      const chips = el("div", "vb-roles"); let role = roles.includes(pre.role) ? pre.role : roles.includes("guitar") ? "guitar" : roles[0];
      for (const r of roles) {
        const b = btn("vb-role", roleLabel(r), () => { role = r; for (const c of chips.children) c.setAttribute("aria-pressed", String(c === b)); });
        b.setAttribute("aria-pressed", String(r === role)); chips.append(b);
      }
      const prompt = el("textarea"); prompt.rows = 3; prompt.placeholder = "Dreamy chorus electric guitar arpeggios, shimmering reverb"; prompt.value = pre.prompt || "";
      const range = rangeSelect(true);
      if (pre.section && [...range.options].some((o) => o.value === pre.section)) range.value = pre.section;
      form.append(field("Role", chips), field("Prompt", prompt), field("Where", range));
      let notes = null;
      if (caps.sheetsage2) {
        const row = el("label", "vb-check"); notes = el("input"); notes.type = "checkbox"; notes.checked = Boolean(pre.extractNotes);
        row.append(notes, el("span", "", "Extract notes too")); form.append(row);
      }
      return () => {
        const text = prompt.value.trim(); if (!text) { prompt.focus(); return null; }
        return { role, prompt: text, range: range.value, extractNotes: Boolean(notes?.checked) };
      };
    }, "Generate Layer");
    if (v) legoJob({ role: v.role, prompt: v.prompt, section: v.range, extractNotes: v.extractNotes });
  }

  // A Lego job from plain fields: a section, or start_sec (+ duration), or the full track.
  function legoJob({ role, prompt, section, start_sec, duration, extractNotes = false }) {
    const sp = section && section !== "full" ? findSection(ir, section) : null;
    if (section && section !== "full" && !sp) throw new Error(`No section "${section}"`);
    let start = sp ? secOf(sp.start) : Number.isFinite(+start_sec) && start_sec !== null && start_sec !== "" ? Math.max(0, +start_sec) : null;
    let end = sp ? secOf(sp.end) : start != null && +duration > 0 ? start + +duration : null;
    const meta = { role, prompt, start: start ?? 0, end, extractNotes: Boolean(extractNotes) };
    const body = { stem_role: role, prompt, bpm: Math.round(ir.bpm), wait_sec: 0 };
    if (/^[A-G][#b]? (major|minor)$/.test(ir.key)) body.key = ir.key;
    const beats = Number(ir.meter.split("/")[0]);
    if ([2, 3, 4, 6].includes(beats)) body.timesignature = beats;
    if (start != null) { body.start_sec = +start.toFixed(3); if (end != null) body.duration = +(end - start).toFixed(3); }
    return enqueueLego(body, meta);
  }

  // Sequential Lego layering: when several AI audio layers are requested together (e.g. drums, then piano, then bass),
  // each one waits for the previous layer to mount & load so its backing bounce INCLUDES the prior layers and the whole
  // band locks to one groove. (The Studio GPU runs heavy jobs one at a time anyway, so total wall time is identical.)
  let legoChain = Promise.resolve();
  function enqueueLego(body, meta) {
    const qKey = `lego-q:${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const branch = history.branch;
    const label = roleLabel(meta.role);
    const queued = jobs.size > 0 || [...pendingLanes.keys()].some((k) => k.startsWith("lego-q:"));
    pendingLanes.set(qKey, { name: `AI ${label}`, sub: queued ? "Waiting for previous layer..." : `Preparing ${label.toLowerCase()}...`, kind: "audio", branch });
    renderRuler(); renderLanes(); renderRenderStatus();

    const run = async () => {
      try {
        const p = pendingLanes.get(qKey);
        if (p) { p.sub = "Bouncing current mix..."; renderLanes(); }
        const job = await submitJob("lego", body, meta, { qKey });
        if (!job) return null;
        pendingLanes.delete(qKey);
        renderRuler(); renderLanes();
        await job._done;
        return job;
      } finally {
        pendingLanes.delete(qKey);
        renderRuler(); renderLanes();
      }
    };
    legoChain = legoChain.catch(() => {}).then(run);
    return Promise.resolve({ queued: true, role: meta.role });
  }

  async function openRepaintDialog(pre = {}) {
    const L = secOf(timelineBeats(ir));
    const v = await dialog("Repaint Section", (form) => {
      const range = rangeSelect(false);
      const start = el("input"), end = el("input");
      for (const x of [start, end]) { x.type = "number"; x.step = "0.1"; x.min = "0"; x.max = String(Math.floor(L * 10) / 10); }
      const fill = () => { const sp = sectionSpans(ir).find((x) => x.id === range.value); if (sp) { start.value = secOf(sp.start).toFixed(1); end.value = Math.min(L, secOf(sp.end)).toFixed(1); } };
      range.onchange = fill; fill();
      if (Number.isFinite(+pre.start_sec) && Number.isFinite(+pre.end_sec)) { start.value = (+pre.start_sec).toFixed(1); end.value = Math.min(L, +pre.end_sec).toFixed(1); }
      const times = el("div", "vb-times"); times.append(field("Start, s", start), field("End, s", end));
      const prompt = el("textarea"); prompt.rows = 3; prompt.placeholder = "Half-time breakdown, big toms, rising synth swell"; prompt.value = pre.prompt || "";
      const lyrics = el("textarea"); lyrics.rows = 2; lyrics.placeholder = "Optional"; lyrics.value = pre.lyrics || "";
      form.append(field("Section", range), times, field("Prompt", prompt), field("Lyrics", lyrics));
      return () => {
        const a = Number(start.value), b = Number(end.value), text = prompt.value.trim();
        if (!(a >= 0 && b > a + 0.5 && b <= L + 0.01)) { end.focus(); return null; }
        if (!text) { prompt.focus(); return null; }
        return { start: a, end: b, prompt: text, lyrics: lyrics.value.trim() };
      };
    }, "Repaint");
    if (v) repaintJob(v);
  }

  function repaintJob({ start, end, prompt, lyrics }) {
    const L = secOf(timelineBeats(ir));
    if (!(start >= 0 && end > start + 0.5 && end <= L + 0.01)) throw new Error(`Repaint needs 0 <= start < end <= ${L.toFixed(1)} s, at least 0.5 s long`);
    const body = { start_sec: start, end_sec: end, prompt, match_loudness: true, wait_sec: 0 };
    if (lyrics) body.lyrics = lyrics;
    return submitJob("repaint", body, { start, end, prompt });
  }

  // ACE-Step 1.5 Cover: a library track re-made in a new style, its melody kept as strongly as asked. A track this
  // project does not hold gets a branch of its own, so the cover never lands on an unrelated song.
  function coverJob({ sessionId, title = "", prompt, lyrics = "", strength = 0.72, bpm = null, key = null, duration = null }) {
    if (!caps.cover) throw new Error("Cover is not available on this engine");
    leaveAb();
    const text = String(prompt || "").trim(); if (!text) throw new Error("A cover needs a new style description");
    const s = Math.max(0.2, Math.min(1, Number.isFinite(+strength) && strength !== null && strength !== "" ? +strength : 0.72));
    const own = history.hasRender(sessionId) || ir.stemSet?.sessionId === sessionId || ir.layers.some((l) => l.sessionId === sessionId);
    if (ir.layers.length && !own) openBranch(`Cover of ${title || "Track"}`);
    const body = { session_id: sessionId, prompt: text, lyrics: String(lyrics || ""), strength: +s.toFixed(2), wait_sec: 0 };
    if (Number(bpm) > 0) body.bpm = Math.round(Number(bpm));
    if (key) body.key = String(key);
    if (Number(duration) > 0) body.duration = Math.round(Number(duration));
    return submitJob("cover", body, { prompt: text, title, bpm: body.bpm || null, strength: body.strength }, { source: { body: {}, kind: "cover" } });
  }

  function openBranch(title) {
    leaveAb();
    engine.stop(); engine.pos = 0; loopId = null;
    history.newBranch(title);
    ir = history.working; engine.setSong(ir); applyLoop(); render(); hooks.syncUrl();
  }

  async function submitJob(task, body, meta, { qKey = null, source = null } = {}) {
    let src = { kind: "none" };
    stemJob = { text: "Sending to the Studio..." }; renderRenderStatus();
    try {
      src = source || await ensureBackingSession();
      stemJob = { text: "Sending to the Studio..." }; renderRenderStatus();
      Object.assign(body, src.body);
      const r = await fetch(`/api/vibe/${task}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.id) throw new Error(data.error || `HTTP ${r.status}`);
      let resolveDone;
      const done = new Promise((res) => { resolveDone = res; });
      const job = { id: data.id, task, branch: history.branch, startedAt: Date.now(), status: data.status || "queued", meta: { ...meta, source: src.kind, sourceLayer: src.layerId || null }, _done: done, _resolve: resolveDone };
      if (qKey) pendingLanes.delete(qKey);
      jobs.set(job.id, job); saveJobs();
      renderRuler(); renderLanes(); renderRenderStatus();
      pollJob(job);
      return job;
    } catch (e) {
      hooks.toast(`${TASK_LABEL[task]} failed: ${e.message || e}`);
      return null;
    } finally { stemJob = null; renderRenderStatus(); }
  }

  async function pollJob(job) {
    for (;;) {
      if (!jobs.has(job.id)) { job._resolve?.(); return; }
      let data = null;
      try { const r = await fetch(`/api/vibe/jobs/${job.id}`); data = await r.json(); if (!r.ok && !data?.status) throw new Error(data?.error || `HTTP ${r.status}`); }
      catch (e) { data = { status: job.status }; }
      if (data.status === "ready") { jobs.delete(job.id); saveJobs(); try { await mountJob(job, data); } finally { job._resolve?.(); } return; }
      if (data.status === "error") { jobs.delete(job.id); saveJobs(); hooks.toast(`${TASK_LABEL[job.task] || "Job"} failed: ${data.error || "the engine stopped"}`); renderRuler(); renderLanes(); renderRenderStatus(); job._resolve?.(); return; }
      job.status = data.status || job.status;
      const pEl = lanes.querySelector(`.vb-lane[data-pending="job:${CSS.escape(job.id)}"] .vb-pending-text`);
      if (pEl) pEl.textContent = jobText(job);
      renderRenderStatus();
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  // Suggested gain from the Studio when it has one, else bring the layer's RMS near -18 dB (never louder).
  function gainVolume(data) {
    const db = Number.isFinite(data.suggested_gain_db) ? data.suggested_gain_db : Number.isFinite(data.rms_db) ? Math.max(-12, Math.min(0, -18 - data.rms_db)) : -3;
    return +Math.max(0.05, Math.min(1, 0.85 * 10 ** (db / 20))).toFixed(2);
  }

  async function mountJob(job, data) {
    if (job.branch && job.branch !== history.branch && history.branches.includes(job.branch)) checkout(job.branch, null);
    leaveAb();
    const before = history.version;
    const next = structuredClone(ir);
    const audio = { sourceMode: "stem", stemUrl: data.audio_url, flacUrl: data.flac_url || "", jobId: data.id, duration: data.duration, peakDb: data.peak_db, rmsDb: data.rms_db, volume: gainVolume(data), promptPhrase: job.meta.prompt };
    const taken = new Set(next.layers.map((l) => l.id));
    const uid = (base) => { let id = base, n = 2; while (taken.has(id)) id = `${base}-${n++}`; return id; };
    let layer, message, note;
    if (job.task === "lego") {
      const label = roleLabel(job.meta.role);
      const o = Number.isFinite(data.offset_sec) ? data.offset_sec : job.meta.start || 0;
      layer = { ...audio, id: uid(`ai-${job.meta.role}`), name: `AI ${label}`, kind: "lego", offsetSec: o };
      message = `+ AI ${label} Layer`;
      note = `AI ${label} layer is in at ${fmt(o)}-${fmt(o + data.duration)}.`;
    } else if (job.task === "cover") {
      // The cover is a whole new mix: everything that sounded before is muted, one click away to compare.
      for (const l of next.layers) if (engine.audible(l)) l.muted = true;
      if (!ir.layers.length && job.meta.bpm) next.bpm = job.meta.bpm;
      layer = { ...audio, id: uid("cover"), name: `Cover${job.meta.title ? ` of ${job.meta.title}` : ""}`, kind: "cover", offsetSec: data.offset_sec || 0 };
      message = layer.name;
      note = ir.layers.length ? `${layer.name} is in. What played before is muted: unmute it to compare.` : `${layer.name} is in.`;
    } else {
      const { start, end } = job.meta;
      // The repaint is the new full mix: what it was made from stops sounding, so nothing doubles.
      for (const l of next.layers) {
        const src = job.meta.source;
        if ((src === "repaint" && l.id === job.meta.sourceLayer) || (src === "stems" && isStem(l) && l.kind === "stem") || (src === "render" && !isStem(l)) || (src === "mix" && engine.audible(l))) l.muted = true;
      }
      layer = { ...audio, id: uid("repaint"), name: `Repaint ${fmt(start)}-${fmt(end)}`, kind: "repaint", offsetSec: data.offset_sec || 0, region: { start, end } };
      message = `Repaint ${fmt(start)}-${fmt(end)}`;
    }
    next.layers.push(layer);
    if (!next.layers.some((l) => !isStem(l)) || next.mixSource === "draft") next.mixSource = "all";
    if (!ir.layers.length) {
      const bars = Math.max(1, Math.ceil(((layer.offsetSec + data.duration) * next.bpm) / 60 / meterBeats(next.meter)));
      next.sections = [{ id: "track", name: "Track", bars }];
    }
    const c = setWorking(next, { commit: message });
    if (job.task === "repaint") note = before ? `Repainted ${fmt(job.meta.start)}-${fmt(job.meta.end)}. ${before} is before, ${c.v} is after: click either to compare.` : `Repainted ${fmt(job.meta.start)}-${fmt(job.meta.end)}.`;
    hooks.note?.({ content: note, v: c?.v, badges: [{ kind: "add", text: layer.name }], summary: `added studio audio layer "${layer.id}" (${layer.kind})` });
    hooks.toast(job.task === "repaint" ? "Repaint ready" : `${layer.name} ready`);
    await loadStems([layer.stemUrl]);
    if (job.task === "lego" && job.meta.extractNotes && caps.sheetsage2) extractLayerNotes(layer.id).catch((e) => hooks.toast(String(e.message || e)));
  }

  // Demucs splits only library sessions, so the repaint goes back to the library first, then splits like any track.
  async function resplit(l) {
    if (stemJob) return;
    try {
      stemJob = { text: "Fetching the repaint..." }; renderRenderStatus();
      const blob = await (await fetch(l.flacUrl || `${l.stemUrl}?format=flac`)).blob();
      stemJob = { text: `Uploading the repaint · ${(blob.size / 1e6).toFixed(1)} MB` }; renderRenderStatus();
      const up = await api.upload(new File([blob], `${ir.title || "Vibe"} ${l.name}.flac`, { type: "audio/flac" }));
      stemJob = null;
      await openStems(up.id, { title: l.name, mute: [l.id] });
    } catch (e) {
      stemJob = null; hooks.toast(`Stems failed: ${e.message || e}`); renderRenderStatus();
    }
  }

  try { for (const j of JSON.parse(localStorage.getItem(JOBS_KEY) || "[]")) if (j?.id) { jobs.set(j.id, j); pollJob(j); } } catch {}

  // ---------- score / Piano Roll to editable Vibe layers
  // Imports any score model (from Piano Roll or a library track's ABC) as real editable note layers in Vibe.
  // Notes arrive in whole-note units and become quarter-note beats; voices keep their relative alignment and instruments.
  function mountScore(model, meta = {}) {
    leaveAb();
    const voices = scoreToLayerNotes(model);
    if (!voices.length) throw new Error("No notes found in this score");
    const meter = /^\d+\s*\/\s*\d+$/.test(String(model.meter || "")) ? String(model.meter).replace(/\s/g, "") : "4/4";
    const bpb = meterBeats(meter);
    const bpm = Math.max(40, Math.min(220, Math.round(Number(model.tempo) || 120)));
    const { tonic, acc, mode } = keyParts(model.key || "C major");
    const key = `${tonic}${acc} ${mode}`;
    let maxEnd = 0;
    const seenIds = new Set(meta.append ? ir.layers.map((l) => l.id) : []);
    const makeId = (raw, fallback) => {
      let id = String(raw || fallback).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || fallback;
      let n = 2;
      while (seenIds.has(id)) id = `${id.slice(0, 20)}-${n++}`;
      seenIds.add(id);
      return id;
    };
    const imported = voices.map(({ idx, name, notes }, pos) => {
      const cleanName = name || (voices.length === 1 ? "Melody" : `Voice ${pos + 1}`);
      const inst = meta.instruments?.[idx] || "piano";
      for (const n of notes) if (n.start + n.dur > maxEnd) maxEnd = n.start + n.dur;
      const role = pos === 0 || /vocal|melody|lead/i.test(cleanName) ? "melody" : "chords";
      const instPrompt = INSTRUMENT_MAP[inst]?.prompt || "acoustic grand piano";
      return {
        id: makeId(cleanName, pos === 0 ? "melody" : `voice-${pos + 1}`),
        name: cleanName.slice(0, 40),
        role,
        instrument: inst,
        locked: false,
        volume: 0.85,
        notes,
        promptPhrase: `${cleanName.toLowerCase()}, ${instPrompt}`,
      };
    });
    const bars = Math.max(4, Math.ceil(maxEnd / bpb - 1e-9));
    const sections = partSections(bars);
    const chords = [...new Set((model.chords || []).map((c) => c.symbol).filter(Boolean))].slice(0, 12);
    const dnaParts = [String(meta.caption || "").trim(), chords.length ? `chord progression: ${chords.join(" - ")}` : ""].filter(Boolean);
    const title = String(meta.title || "Imported Score").trim().slice(0, 60) || "Imported Score";

    engine.stop(); engine.pos = 0; loopId = null;
    let next;
    if (meta.append && ir.layers.length) {
      const mergedBars = Math.max(totalBeats(ir) / meterBeats(ir.meter), bars);
      next = normalize({
        ...ir,
        vibeDna: ir.vibeDna || dnaParts.join(", "),
        sections: mergedBars > totalBeats(ir) / meterBeats(ir.meter) ? sections : ir.sections,
        layers: [...ir.layers, ...imported],
      });
    } else {
      if (ir.layers.length) history.newBranch(title.slice(0, 28));
      const base = history.working;
      next = normalize({
        ...base,
        title,
        bpm,
        key,
        meter,
        vibeDna: dnaParts.join(", "),
        sections,
        layers: imported,
      });
    }
    ir = next; engine.setSong(ir); applyLoop();
    const c = setWorking(next, { commit: `Import ${title} notes` });
    render();
    const totalNotes = imported.reduce((sum, l) => sum + l.notes.length, 0);
    return { v: c?.v, title: ir.title, bpm: ir.bpm, key: ir.key, bars, layers: imported.length, notes: totalNotes };
  }

  // ---------- hum to melody (the recorder lives in the assistant panel; the melody lands here)
  // The hum becomes Layer 1 of a fresh project. A project that already has layers keeps them: the hum opens on a
  // branch of its own, so nothing on the current line is replaced.
  function mountHum(mel, meta) {
    leaveAb();
    engine.stop(); engine.pos = 0; loopId = null;
    if (ir.layers.length) history.newBranch(`Hum ${new Date().toTimeString().slice(0, 5)}`);
    const base = history.working;
    const next = normalize({
      ...base, title: base.title && ir.layers.length === 0 ? base.title : "Hummed Melody",
      bpm: mel.bpm, key: mel.key, meter: mel.meter,
      sections: [{ id: "melody", name: "Melody", bars: mel.bars }],
      layers: [{ id: "hum", name: "Hummed Melody", role: "melody", instrument: "piano", locked: true, volume: 0.9, notes: mel.notes, promptPhrase: "hummed lead melody, acoustic grand piano" }],
    });
    ir = next; engine.setSong(ir); applyLoop();
    const c = setWorking(next, { commit: "Hummed Melody" });
    render();
    return { v: c?.v, key: ir.key, bpm: ir.bpm, notes: mel.notes.length, bars: mel.bars };
  }

  // ---------- assistant API: what the Vibe holds right now, patches, and layer edits by name
  const catalog = () => ({
    instruments: INSTRUMENTS.map((i) => ({ id: i.id, label: i.label, category: i.category })),
    drumKits: DRUM_KITS.map((k) => ({ id: k.id, label: k.label })),
    drums: DRUM_VOICES,
  });

  function context() {
    const spb = 60 / ir.bpm, r = renderOf();
    return {
      title: ir.title, bpm: ir.bpm, key: ir.key, meter: ir.meter, lyrics: ir.lyrics.trim() ? `${ir.lyrics.trim().length} chars` : "none",
      project: history.branchLabel(history.branch), version: history.version,
      versions: history.log().slice(-12).map((c) => `${c.v}: ${c.message}`),
      sections: sectionSpans(ir).map((x) => ({ id: x.id, name: x.name, startSec: +(x.start * spb).toFixed(1), endSec: +(x.end * spb).toFixed(1) })),
      lengthSec: +(timelineBeats(ir) * spb).toFixed(1),
      layers: ir.layers.map((l) => ({
        id: l.id, name: l.name, kind: isStem(l) ? l.kind : isDrums(l) ? "drums" : "draft",
        ...(isStem(l) ? { offsetSec: l.offsetSec, durationSec: l.duration } : isDrums(l) ? { drumKit: l.drumKit, hits: l.drumHits.length } : { role: l.role, instrument: l.instrument, notes: l.notes.length }),
        locked: l.locked, muted: l.muted, solo: l.solo, volume: l.volume,
      })),
      mixSource: ir.mixSource, loopSection: loopId, playing: engine.playing,
      studioRender: r ? { id: r.id, status: r.status } : null,
      studioStems: ir.stemSet ? { sessionId: ir.stemSet.sessionId, notLoaded: ir.stemSet.stems.filter((st) => !ir.layers.some((l) => l.stemUrl === st.url)).map((st) => st.name) } : null,
      jobsRunning: [...jobs.values()].map((j) => ({ task: j.task, status: j.status })),
      ...(ir.xray ? { deconstructed: { jobId: ir.xray.jobId, dnaSavedId: ir.xray.dnaSavedId, fallbacks: ir.xray.fallbacks.length, midiLayersMuted: ir.layers.filter((l) => !isStem(l) && l.muted).map((l) => l.id) } } : {}),
      ...(dec?.isActive() ? { deconstructJob: dec.job } : {}),
    };
  }

  function applyAssistantPatch(data) {
    leaveAb();
    const scoped = focus && data && !data.overrideFocus ? { ...data, _focus: focus } : data;
    const res = applyPatch(ir, scoped);
    let c = null;
    if (res.applied.length) { c = setWorking(res.ir, { commit: res.message }); refreshFxPop(); }
    return { badges: res.badges, summary: patchSummary(res), v: c?.v, skipped: res.skipped, errors: res.errors };
  }

  // A layer by id, then by name, then by a name that contains the words ("drums" finds the Drums stem).
  function findLayer(ref) {
    const q = String(ref || "").trim().toLowerCase();
    if (!q) return null;
    return ir.layers.find((l) => l.id.toLowerCase() === q) || ir.layers.find((l) => l.name.toLowerCase() === q)
      || ir.layers.find((l) => (l.stemName || "").toLowerCase() === q)
      || ir.layers.find((l) => l.name.toLowerCase().includes(q) || l.id.toLowerCase().includes(q));
  }

  function setLayer(ref, p = {}) {
    leaveAb();
    const l = findLayer(ref);
    if (!l) throw new Error(`No layer "${ref}" in this project`);
    if (p.remove) { const next = structuredClone(ir); next.layers = next.layers.filter((x) => x.id !== l.id); setWorking(next, { commit: `Remove ${l.name}` }); return `Removed ${l.name}`; }
    const done = [];
    const next = structuredClone(ir), x = next.layers.find((y) => y.id === l.id);
    let commit = null;
    if (p.instrument != null && !isStem(l)) {
      if (isDrums(l)) { if (!DRUM_KIT_MAP[p.instrument]) throw new Error(`Unknown drum kit "${p.instrument}"`); x.drumKit = p.instrument; done.push(`${l.name} on ${DRUM_KIT_MAP[p.instrument].label}`); }
      else { if (!INSTRUMENT_MAP[p.instrument]) throw new Error(`Unknown instrument "${p.instrument}"`); x.instrument = p.instrument; done.push(`${l.name} on ${INSTRUMENT_MAP[p.instrument].label}`); }
      commit = done[0];
    }
    for (const [k, on, off] of [["muted", "Muted", "Unmuted"], ["solo", "Soloed", "Unsoloed"], ["locked", "Locked", "Unlocked"]]) {
      if (typeof p[k] === "boolean") { x[k] = p[k]; done.push(`${p[k] ? on : off} ${l.name}`); }
    }
    if (Number.isFinite(+p.volume) && p.volume !== null && p.volume !== "") { x.volume = Math.max(0, Math.min(1, +p.volume)); done.push(`${l.name} volume ${Math.round(x.volume * 100)}%`); }
    if (!done.length) throw new Error("Nothing to change on that layer");
    setWorking(next, { commit });
    return done.join(", ");
  }

  // ---------- wire static controls
  $("vb-play").onclick = () => { engine.toggle(); renderTransport(); };
  if ($("vb-rew")) $("vb-rew").onclick = () => { engine.seek(0); drawPlayhead(0); };
  $("vb-bpm").onchange = () => {
    leaveAb();
    const v = Number($("vb-bpm").value);
    if (!(v >= 40 && v <= 220)) { $("vb-bpm").value = String(ir.bpm); return; }
    setWorking({ ...ir, bpm: v }, { commit: `Tempo ${v} BPM` });
  };
  const keySel = $("vb-key");
  for (const k of KEY_NAMES) keySel.append(new Option(k.label, k.value));
  keySel.onchange = () => { leaveAb(); setWorking({ ...ir, key: keySel.value.replace("♯", "#").replace("♭", "b") }, { commit: `Key ${keySel.value}` }); };
  $("vb-ver").onclick = openVersionMenu;
  async function refreshCaps(force = false) {
    if (caps.stems && !force) return caps;
    const c = await stemCapabilities(force);
    caps = c || { stems: false };
    renderRenderStatus(); renderLanes();
    hooks.onCapabilities?.(caps);
    return caps;
  }
  refreshCaps();
  dec = createDeconstructController({
    getCaps: () => caps,
    refreshCaps: (force) => refreshCaps(force),
    getSong: () => (ab ? ab.head : ir),
    openSong: (song, message) => openDeconstructed(song, message),
    patchXray: (fields, message) => patchXray(fields, message),
    toast: (t) => hooks.toast(t),
    onStateChange: () => dec?.syncHeader(),
  });
  dec.mountHeader(document.querySelector(".vv-head"), $("vv-starters"));
  if ($("vv-lab")) document.querySelector(".vv-head").insertBefore($("vv-lab"), $("vv-starters")); // Sound Lab sits right beside + Starter
  // "+ Starter" folds to "+" when a crowded header needs the room (see .vv-head container rules).
  $("vv-starters").replaceChildren("+", el("span", "vv-lbl", " Starter"));
  $("vv-starters").setAttribute("aria-label", "Starter");
  new ResizeObserver(() => { drawClips(); drawPlayhead(engine.pos); }).observe(lanes);

  // Resume following renders still in flight from an earlier visit.
  for (const c of history.allCommits()) for (const r of c.renders || []) {
    if (!["complete", "failed", "stopped"].includes(r.status)) setTimeout(() => followRender(r.id), 0);
  }

  render(); ensureLoaded();
  syncOrbit();
  dec.resume();

  return {
    // Piano Roll edits land in the working song as they happen; one commit when the roll closes or moves on.
    commitRollEdits() {
      if (!pendingRollEdit) return null;
      leaveAb();
      const name = pendingRollEdit; pendingRollEdit = null;
      return setWorking(ir, { commit: `Edit ${name} in Piano Roll` });
    },
    toggle() { engine.toggle(); renderTransport(); },
    // Drum Rack: open a drum layer by id or name (false when it is not a drum layer), close it, or ask which is open.
    openDrumRack(ref) { const l = findLayer(ref); return l ? openDrumRack(l.id) : false; },
    closeDrumRack: () => closeDrumRack(),
    get drumRackLayer() { return rackLayerId; },
    rewind() { if (!ir.layers.length) return false; engine.seek(0); drawPlayhead(0); return true; },
    toggleLayerMute(index) { const l = ir.layers[index]; if (!l) return false; editLayer(l.id, (y) => { y.muted = !y.muted; }); return true; },
    soloLayer(index, opts) { const l = ir.layers[index]; if (!l) return false; toggleSoloLayer(l.id, opts); return true; },
    clearSolo,
    resetMix,
    unlockAll,
    projects: () => history.projects(),
    projectId: () => history.branch,
    openProject,
    renameProject,
    duplicateProject,
    deleteProject,
    findProject,
    startCompare,
    restoreVersion,
    versionsInfo: () => {
      const log = history.log();
      return { current: history.version, latest: log[log.length - 1]?.v || null, total: log.length, comparing: ab ? `${ab.otherV} vs ${ab.baseV}` : null };
    },
    exportAudio,
    mp4Prefs: loadMp4Prefs,
    hasAudio: canWav,
    hasDraft,
    redraw() { drawClips(); if (ir.layers.length) renderWave(); drawPlayhead(engine.pos); },
    // A/B: flip between this version and the one before it (side "before" | "head"); false when there is none.
    toggleAb: (side) => toggleAb(side),
    canCompare: () => Boolean(ab || beforeCommit()),
    get comparing() { return Boolean(ab); },
    leaveAb() { if (leaveAb()) render(); },
    loadStarter,
    starters: STARTERS,
    refreshSoundFont: () => renderSoundFont(),
    drawNotes,
    urlParams() { return { branch: history.branch, v: history.version }; },
    applyUrl({ branch, v }) {
      if (!branch && !v) return;
      if (branch === history.branch && (!v || v === history.version)) return;
      checkout(branch || history.branch, v || null);
    },
    // Notes edited in the Piano Roll (whole-note units) flow back into the layer; one commit when Vibe opens again.
    syncLayerInstrument(layerId, instrumentId) {
      leaveAb();
      const layer = ir.layers.find((l) => l.id === layerId);
      if (!layer || isStem(layer) || isDrums(layer) || !INSTRUMENT_MAP[instrumentId] || layer.instrument === instrumentId) return;
      layer.instrument = instrumentId;
      pendingRollEdit = layer.name;
      setWorking(ir, { quiet: true }); renderLanes();
    },
    syncLayerNotes(layerId, wholeNotes) {
      leaveAb();
      const layer = ir.layers.find((l) => l.id === layerId); if (!layer) return;
      const old = new Map(layer.notes.map((n) => [`${n.pitch}@${n.start.toFixed(4)}`, n.vel]));
      layer.notes = wholeNotes.map((n) => { const start = n.start * 4; return { pitch: n.pitch, start, dur: n.dur * 4, vel: old.get(`${n.pitch}@${start.toFixed(4)}`) ?? 96 }; });
      pendingRollEdit = layer.name;
      setWorking(ir, { quiet: true }); drawClips();
    },
    // From the library: a track already in this project splits here; any other opens on a branch of its own.
    openTrack(sessionId, meta) {
      leaveAb();
      if (ir.layers.length && !history.hasRender(sessionId) && ir.stemSet?.sessionId !== sessionId) openBranch(meta.title || "Track");
      return openStems(sessionId, { studioOnly: true, ...meta });
    },
    get lastExport() { return lastExport; },
    get history() { return history; },
    mountHum,
    mountScore,
    findLayer: (ref) => { const l = findLayer(ref); return l ? structuredClone(l) : null; },
    get ir() { return ir; },
    get caps() { return caps; },
    refreshCaps,
    // Deconstruct: the same controller the header buttons use, for the Producer and the UI manifest.
    deconstruct: dec,
    onDeconstructAction: {
      open_deconstruct: () => dec.openPicker(),
      save_dna: async ({ title, slug } = {}) => `Saved DNA: ${await dec.saveCurrentDna({ title, slug })}`,
      open_xray: () => dec.openXray(),
    },
    catalog,
    context,
    applyPatch: applyAssistantPatch,
    // v0.5: Focus Selection, listen-and-improve support, Export Pro, context preview and the Sound Lab.
    getFocus: focusCopy,
    setFocus: (f) => setFocus(f),
    clearFocus: () => clearFocus(),
    discardVersion: (prevV, curV) => discardVersion(prevV, curV),
    renderMasterWav: (opts) => renderMasterWav(opts),
    exportStemsZip: () => exportStemsBundle(),
    exportSeamlessLoop: () => exportSeamlessLoop(),
    exportAbletonAls: () => exportAbletonAls(),
    previewInstrumentInContext: (instId, opts) => previewInstrumentInContext(instId, opts),
    previewOpenLayer: () => previewOpenLayer(),
    openSoundLab: (tab) => openLab(null, tab),
    get analyser() { return analyser || ensureAnalyser(); },
    // Actions the assistant runs; each returns a short past-tense label for the chat, or throws.
    act: {
      setBpm(bpm) { leaveAb(); const v = Math.round(Number(bpm)); if (!(v >= 40 && v <= 220)) throw new Error("BPM must be 40 to 220"); setWorking({ ...ir, bpm: v }, { commit: `Tempo ${v} BPM` }); return `Tempo ${v} BPM`; },
      setKey(key) {
        leaveAb();
        const { tonic, acc, mode } = keyParts(key);
        const k = `${tonic}${acc} ${mode === "minor" ? "minor" : "major"}`;
        setWorking({ ...ir, key: k }, { commit: `Key ${k}` }); return `Key ${k}`;
      },
      setLayer(ref, props) { return setLayer(ref, props); },
      play() { engine.play(); renderTransport(); return "Playing"; },
      stop() { engine.stop(); renderTransport(); return "Stopped"; },
      async exportMaster() { await exportMaster(); return lastExport ? `Exported ${lastExport.name}` : "Export"; },
      fork() { return `Forked to ${forkBranch().replace("fork-", "Fork ")}`; },
      newBranch(title) { startCanvas(title); return "Started clean canvas"; },
      composeScoreLayer: (p) => composeScoreLayer(p),
      renderToStems: (p) => renderToStems(p),
      jamToStems: (p) => jamToStems(p),
      checkout(v) { if (!history.commitOf(v)) throw new Error(`No version ${v}`); const c = history.commitOf(v); checkout(history.branches.includes(c.branch) ? c.branch : history.branch, v); return `Opened ${v}`; },
      async render() { if (isStandalone(caps)) throw new Error("Connect a local audio engine to render"); if (!ir.layers.some((l) => !isStem(l) && !isDrums(l) && l.notes.length)) throw new Error("Nothing to render yet"); return caps.stems ? renderToStems() : (await renderTrack(), "Render started"); },
      // run: true starts the Studio job at once when the fields are complete; otherwise the form opens filled in.
      async addAudioLayer(p) {
        if (!caps.lego) throw new Error("Lego is not available");
        if (!ir.layers.length) throw new Error("Add something to Vibe first: the layer is generated over the current mix");
        const ready = (caps.lego_roles || []).includes(p.role) && String(p.prompt || "").trim();
        if (p.run === true && ready) {
          if (!(await legoJob({ role: p.role, prompt: String(p.prompt).trim(), section: p.section, start_sec: p.start_sec, duration: p.duration, extractNotes: p.extractNotes === true }))) throw new Error("The Studio did not take the job");
          return `Generating ${roleLabel(p.role).toLowerCase()} layer`;
        }
        openLegoDialog(p); return `Opened + Layer for ${p.role || "a layer"}`;
      },
      async extractLayerNotes(ref) { return (await extractLayerNotes(ref, { quiet: true })).label; },
      async repaint(p) {
        if (!caps.repaint) throw new Error("Repaint is not available");
        if (audioSource().kind === "bounce") throw new Error("Needs studio audio in Vibe first");
        const a = +p.start_sec, b = +p.end_sec, text = String(p.prompt || "").trim();
        if (p.run === true && Number.isFinite(a) && Number.isFinite(b) && text) {
          if (!(await repaintJob({ start: a, end: b, prompt: text, lyrics: String(p.lyrics || "").trim() }))) throw new Error("The Studio did not take the job");
          return `Repainting ${fmt(a)}-${fmt(b)}`;
        }
        openRepaintDialog(p); return "Opened Repaint";
      },
      async cover(p) {
        if (!(await coverJob(p))) throw new Error("The Studio did not take the cover");
        return `Making a cover${p.title ? ` of ${p.title}` : ""}`;
      },
      exportMidi: () => `Exported ${exportMidi()}`,
      async exportStemsZip() { return `Exported ${await exportStemsBundle()}`; },
      async exportSeamlessLoop() { return `Exported ${await exportSeamlessLoop()}`; },
      async exportAbletonAls() { return `Exported ${await exportAbletonAls()}`; },
      applyFxChain: (layer, chain, scope) => applyLayerFxChain(layer, chain, scope),
      setAtmosphere: (p) => setAtmosphere(p),
      mutateSong: (scope, seed) => mutateSong(scope, seed),
      addEarCandy: (p) => addEarCandy(p),
      setFocus({ layer = null, section = null, clear = false } = {}) {
        if (clear || (!layer && !section)) { clearFocus(); return "Focus cleared"; }
        const f = setFocus({ layer, section });
        return `Focused on ${[f?.layerName, f?.sectionName].filter(Boolean).join(" in ")}`;
      },
      exportAbc: () => `Exported ${exportAbc()}`,
      loopSection(ref, play = false) {
        const off = ref == null || /^(|off|none|null)$/i.test(String(ref).trim());
        const s = off ? null : findSection(ir, ref);
        if (!off && !s) throw new Error(`No section "${ref}"`);
        loopId = s ? s.id : null; applyLoop();
        if (s && play) { engine.seek(s.start); if (!engine.playing) engine.play(); }
        renderRuler(); renderTransport();
        return s ? `Looping ${s.name}${play ? ", playing" : ""}` : "Loop off";
      },
      seek({ bar, beat, seconds } = {}) {
        const bpb = meterBeats(ir.meter);
        let at;
        if (Number.isFinite(+seconds) && seconds !== null && seconds !== "") at = (+seconds * ir.bpm) / 60;
        else if (Number.isFinite(+bar) && bar !== null && bar !== "") at = (Math.max(1, +bar) - 1) * bpb + (Number.isFinite(+beat) ? +beat : 0);
        else if (Number.isFinite(+beat) && beat !== null && beat !== "") at = +beat;
        else throw new Error("Give bar, beat or seconds");
        at = Math.max(0, Math.min(timelineBeats(ir), at));
        engine.seek(at); drawPlayhead(at);
        return `At bar ${Math.floor(at / bpb) + 1}.${Math.floor(at % bpb) + 1}`;
      },
      undo() {
        const c = history.commitOf(history.version);
        if (!c?.parent || !history.commitOf(c.parent)) throw new Error("Nothing to undo");
        checkout(history.branch, c.parent);
        return `Back to ${c.parent}`;
      },
      setMixSource(source) {
        leaveAb();
        if (!["all", "draft", "stem"].includes(source)) throw new Error("source must be all, draft or stem");
        if (!(ir.layers.some(isStem) && ir.layers.some((l) => !isStem(l)))) throw new Error("Needs both note layers and studio audio");
        setWorking({ ...ir, mixSource: source }, { quiet: true }); render();
        return source === "all" ? "Playing everything" : source === "draft" ? "Playing the draft only" : "Playing studio audio only";
      },
      async addStem(name) {
        const st = ir.stemSet?.stems.find((x) => x.name.toLowerCase() === String(name || "").trim().toLowerCase());
        if (!st) throw new Error(ir.stemSet ? `No ${name} stem; there are ${ir.stemSet.stems.map((x) => x.name).join(", ")}` : "No split stems in this project");
        if (ir.layers.some((l) => isStem(l) && l.stemUrl === st.url)) throw new Error(`${titleCase(st.name)} is already on the timeline`);
        await mountStems(ir.stemSet, [st.name], `Add ${titleCase(st.name)} stem`);
        return `Added ${titleCase(st.name)} stem`;
      },
    },
  };
}

export { createSong };
