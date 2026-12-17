// Song IR: the one musical model of a Vibe project, its patches, its git-style history and its exporters.
// Time: notes in beats (quarter notes) from the song start, drum hits in sixteenth steps from the song start.
// Guardrails only stop crashes (non-numbers, MIDI 0..127, BPM 40..220) and protect locked layers; every
// musical choice inside those bounds is left to the producer.
import { toABC } from "./abc.js";
import { INSTRUMENT_MAP, normalizeInstrument } from "./sound.js";
import { DRUM_KIT_MAP, DRUM_VOICES } from "./drums.js";
import { normalizeBus, normalizeFx } from "./dsp.js";
import { buildChordProgression, buildBassline, buildDrumGroove, humanizeLayerNotes, VOICINGS, BASS_STYLES, DRUM_STYLES } from "./theory.js";
export { critiqueSong } from "./critic.js";

export const STORAGE_KEY = "studio.vibe.v1";
export const DEFAULT_ENERGY = 70;
// "ride" is part of the shared drum contract; listing it here keeps old and new drum modules loading the same IR.
const DRUM_SET = new Set([...DRUM_VOICES, "ride"]);
// Kit ids a drum piece may borrow from: the loaded catalog plus the 12 studio kits of the shared contract.
const PIECE_KITS = new Set(["lofi", "trap808", "rock", "house", "dnb", "metal", "synthwave", "phonk", "jazz", "indie", "acoustic", "orchestral"]);
const MAX_COMMITS = 80;

const num = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : fallback);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const str = (v, fallback = "") => (typeof v === "string" ? v : v == null ? fallback : String(v));
const clone = (x) => JSON.parse(JSON.stringify(x));
const slug = (s) => str(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32);

export function meterBeats(meter) {
  const m = str(meter, "4/4").match(/(\d+)\s*\/\s*(\d+)/);
  if (!m) return 4;
  const n = clamp(num(Number(m[1]), 4), 1, 32), d = clamp(num(Number(m[2]), 4), 1, 32);
  return (n * 4) / d;
}
export const stepsPerBar = (ir) => Math.round(meterBeats(ir.meter) * 4);
export const totalBars = (ir) => ir.sections.reduce((a, s) => a + s.bars, 0);
export const totalBeats = (ir) => totalBars(ir) * meterBeats(ir.meter);

// Start and end (in beats) of every section, in song order.
export function sectionSpans(ir) {
  const bpb = meterBeats(ir.meter);
  let at = 0;
  return ir.sections.map((s) => { const span = { ...s, start: at, end: at + s.bars * bpb, startBar: at / bpb }; at = span.end; return span; });
}

export function createSong(overrides = null) {
  return normalize({
    id: `song-${Date.now().toString(36)}`,
    title: "Untitled Vibe", bpm: 90, key: "A minor", meter: "4/4",
    vibeDna: "",
    sections: [
      { id: "intro", name: "Intro", bars: 4 },
      { id: "verse", name: "Verse", bars: 8 },
      { id: "pre", name: "Pre", bars: 4 },
      { id: "chorus", name: "Chorus", bars: 8 },
    ],
    layers: [],
    ...(overrides && typeof overrides === "object" ? overrides : {}),
  });
}

export const isStem = (l) => l?.sourceMode === "stem";
const isDrumLayer = (l) => !isStem(l) && (l.role === "drums" || l.instrument === "drums" || Boolean(l.drumKit && !INSTRUMENT_MAP[l.instrument]));
export const isDrums = isDrumLayer;

function cleanNote(n) {
  if (!n || typeof n !== "object") return null;
  const pitch = num(n.pitch, NaN), start = num(n.start, NaN), dur = num(n.dur, NaN);
  if (!Number.isFinite(pitch) || !Number.isFinite(start) || !Number.isFinite(dur)) return null;
  return { pitch: clamp(Math.round(pitch), 0, 127), start: Math.max(0, start), dur: clamp(dur, 1 / 64, 4096), vel: clamp(Math.round(num(n.vel, 96)), 1, 127) };
}

function cleanHit(h) {
  if (!h || typeof h !== "object") return null;
  const step = num(h.step, NaN);
  const drum = str(h.drum).toLowerCase();
  if (!Number.isFinite(step) || !DRUM_SET.has(drum)) return null;
  const out = { step: Math.max(0, Math.round(step)), drum, vel: clamp(Math.round(num(h.vel, 100)), 1, 127) };
  // Optional roll and micro-timing; left out at their defaults so existing hits and snapshots stay identical.
  const ratchet = Math.round(num(h.ratchet, 1));
  if (ratchet > 1) out.ratchet = clamp(ratchet, 2, 4);
  const offset = Math.round(clamp(num(h.offset, 0), -0.45, 0.45) * 1000) / 1000;
  if (offset !== 0) out.offset = offset;
  return out;
}

// ---------------------------------------------------------------- drum pieces and synth patches
// Per-voice drum sculpt (layer.drumPieces): only fields that differ from the neutral default are stored, so a
// layer without sculpting has no drumPieces at all.
const PIECE_NUM = { tune: [-12, 12, 0, 2], decay: [0.15, 2, 1, 3], punch: [-1, 1, 0, 3], drive: [0, 1, 0, 3], pan: [-1, 1, 0, 3], volume: [0, 1.5, 1, 3], room: [0, 1, null, 3] };
const roundTo = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

function cleanPiece(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const out = {};
  const kit = str(p.kit).trim();
  if (kit && (PIECE_KITS.has(kit) || DRUM_KIT_MAP[kit])) out.kit = kit;
  for (const [k, [lo, hi, def, d]] of Object.entries(PIECE_NUM)) {
    if (p[k] === undefined || p[k] === null || p[k] === "") continue;
    const v = num(p[k], NaN);
    if (!Number.isFinite(v)) continue;
    const c = roundTo(clamp(v, lo, hi), d);
    if (c !== def) out[k] = c;
  }
  if (p.muted === true) out.muted = true;
  if (p.solo === true) out.solo = true;
  const sample = str(p.customSampleId).trim().slice(0, 64);
  if (sample) out.customSampleId = sample;
  return out;
}

export function cleanDrumPieces(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [voice, piece] of Object.entries(raw)) {
    const v = str(voice).toLowerCase();
    if (!DRUM_SET.has(v)) continue;
    const c = cleanPiece(piece);
    if (Object.keys(c).length) out[v] = c;
  }
  return Object.keys(out).length ? out : null;
}

// 3xOsc synth patch (layer.synth): a preset id plus only the parameters the producer or the user changed. The synth
// plugin resolves preset defaults at play time, so the IR never copies preset tables and never drifts from them.
export const SYNTH_PRESET_IDS = ["supersaw", "sub_3xosc", "warm_juno", "acid_303", "pluck_arp", "reese_bass", "glass_bell", "hyper_lead", "chill_keys", "retro_brass"];
const WAVES = ["sine", "triangle", "sawtooth", "square"];
const FILTER_TYPES = ["lowpass", "bandpass", "highpass"];
const LFO_TARGETS = ["cutoff", "pitch", "amp"];
const OSC_SPEC = { wave: WAVES, octave: [-3, 3, 0], detune: [-100, 100, 1], level: [0, 1, 3] };
const SYNTH_SPEC = {
  osc1: OSC_SPEC, osc2: OSC_SPEC, osc3: OSC_SPEC,
  unison: { voices: [1, 8, 0], detune: [0, 100, 1], spread: [0, 1, 3] },
  filter: { type: FILTER_TYPES, cutoff: [20, 20000, 0], resonance: [0.1, 30, 2], envAmount: [-10000, 10000, 0] },
  ampEnv: { attack: [0.001, 5, 3], decay: [0.001, 5, 3], sustain: [0, 1, 3], release: [0.001, 8, 3] },
  filterEnv: { attack: [0.001, 5, 3], decay: [0.001, 5, 3], sustain: [0, 1, 3] },
  lfo: { rate: [0.05, 20, 2], depth: [0, 1, 3], target: LFO_TARGETS },
};
export const SYNTH_GROUPS = Object.keys(SYNTH_SPEC);

function cleanGroup(raw, spec) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, rule] of Object.entries(spec)) {
    if (raw[k] === undefined || raw[k] === null || raw[k] === "") continue;
    if (typeof rule[0] === "string") { const v = str(raw[k]).toLowerCase(); if (rule.includes(v)) out[k] = v; continue; }
    const v = num(raw[k], NaN);
    if (Number.isFinite(v)) out[k] = roundTo(clamp(v, rule[0], rule[1]), rule[2]);
  }
  return Object.keys(out).length ? out : null;
}

export function cleanSynthPatch(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const preset = str(raw.preset).trim().toLowerCase();
  if (SYNTH_PRESET_IDS.includes(preset)) out.preset = preset;
  for (const [g, spec] of Object.entries(SYNTH_SPEC)) { const c = cleanGroup(raw[g], spec); if (c) out[g] = c; }
  return Object.keys(out).length ? out : null;
}

// Per-parameter locks the user set in the plugin rack: { [paramKey]: true }. Only true flags are kept.
function cleanParamLocks(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(0, 64)) if (v === true && k) out[str(k).slice(0, 32)] = true;
  return Object.keys(out).length ? out : null;
}

// A procedural ear candy design rendered onto a layer: which design, its seed and where it sits.
function cleanEarCandy(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = str(raw.id).trim().slice(0, 32);
  if (!id) return null;
  return {
    id, seed: Math.round(num(raw.seed, 1)), atBeat: clamp(num(raw.atBeat, 0), 0, 100000),
    durationSec: clamp(num(raw.durationSec, 2), 0.05, 60), seamless: Boolean(raw.seamless),
  };
}

// The song-wide Atmosphere pad: XY position, the three macros it drives (all 0..1) and an optional orbit.
const ORBIT_MODES = ["still", "breathe", "orbit", "drift"];
function cleanAtmosphere(raw) {
  if (!raw || typeof raw !== "object") return null;
  const u = (v, d) => +clamp(num(v, d), 0, 1).toFixed(4);
  const out = { x: u(raw.x, 0.5), y: u(raw.y, 0.5), tension: u(raw.tension, 0.5), scatter: u(raw.scatter, 0.5), diffuse: u(raw.diffuse, 0.5) };
  const o = raw.orbit;
  if (typeof o === "string" && ORBIT_MODES.includes(o)) out.orbit = o;
  else if (o && typeof o === "object" && ORBIT_MODES.includes(o.mode)) out.orbit = { mode: o.mode, speed: +clamp(num(o.speed, 0.25), 0, 4).toFixed(3) };
  return out;
}

// paramLocks and earCandy on a layer, only when they hold something.
function optionalExtras(l) {
  const locks = cleanParamLocks(l.paramLocks), candy = cleanEarCandy(l.earCandy);
  return { ...(locks ? { paramLocks: locks } : {}), ...(candy ? { earCandy: candy } : {}) };
}

function cleanLayer(raw, index = 0) {
  const l = raw && typeof raw === "object" ? raw : {};
  const drums = isDrumLayer(l);
  const id = slug(l.id) || slug(l.name) || `layer-${index + 1}`;
  if (isStem(l)) {
    // Studio audio (a Demucs stem, an ACE-Step Lego layer or a Repaint): no notes, only where the audio lives,
    // where it sits on the timeline and how loud it is in the mix.
    const kind = ["stem", "lego", "repaint"].includes(l.kind) ? l.kind : "stem";
    const region = l.region && Number.isFinite(+l.region.start) && Number.isFinite(+l.region.end) ? { start: +l.region.start, end: +l.region.end } : null;
    return {
      id, name: str(l.name, id).slice(0, 40) || id, role: "stem", instrument: "stem", drumKit: null,
      locked: Boolean(l.locked), muted: Boolean(l.muted), solo: Boolean(l.solo),
      volume: clamp(num(l.volume, 0.8), 0, 1), swing: 0, promptPhrase: str(l.promptPhrase).slice(0, 200),
      sourceMode: "stem", stemUrl: str(l.stemUrl), stemName: str(l.stemName, id).slice(0, 24),
      sessionId: str(l.sessionId).slice(0, 64), duration: clamp(num(l.duration, 0), 0, 3600),
      peakDb: num(l.peakDb, null), rmsDb: num(l.rmsDb, null), notes: [], drumHits: [],
      kind, offsetSec: clamp(num(l.offsetSec, 0), 0, 3600), jobId: str(l.jobId).slice(0, 64), flacUrl: str(l.flacUrl).slice(0, 200), region,
      fx: normalizeFx(l.fx),
      ...optionalExtras(l),
    };
  }
  return {
    id,
    name: str(l.name, id).slice(0, 40) || id,
    role: str(l.role, drums ? "drums" : "melody").slice(0, 24),
    instrument: drums ? "drums" : l.instrument === "synth_plugin" ? "synth_plugin" : normalizeInstrument(str(l.instrument, "piano")),
    drumKit: drums ? (DRUM_KIT_MAP[l.drumKit] ? l.drumKit : "lofi") : null,
    locked: Boolean(l.locked), muted: Boolean(l.muted), solo: Boolean(l.solo),
    volume: clamp(num(l.volume, 0.8), 0, 1),
    swing: clamp(num(l.swing, num(l.groove?.swing, 0) > 1 ? num(l.groove?.swing, 0) / 100 : num(l.groove?.swing, 0)), 0, 1),
    promptPhrase: str(l.promptPhrase).slice(0, 200),
    sourceMode: l.sourceMode === "stem" ? "stem" : "draft",
    fx: normalizeFx(l.fx),
    groove: cleanGroove(l.groove, l.swing),
    stemUrl: l.sourceMode === "stem" ? str(l.stemUrl) : "",
    notes: drums ? [] : (Array.isArray(l.notes) ? l.notes.map(cleanNote).filter(Boolean) : []),
    drumHits: drums ? (Array.isArray(l.drumHits) ? l.drumHits.map(cleanHit).filter(Boolean) : []) : [],
    ...optionalSound(l, drums),
    ...optionalExtras(l),
  };
}

// drumPieces on drum layers and synth on note layers, only when they hold something.
function optionalSound(l, drums) {
  if (drums) { const pieces = cleanDrumPieces(l.drumPieces); return pieces ? { drumPieces: pieces } : {}; }
  const synth = cleanSynthPatch(l.synth);
  return synth ? { synth } : {};
}

function cleanSections(list) {
  const out = [];
  const seen = new Set();
  for (const [i, s] of (Array.isArray(list) ? list : []).entries()) {
    if (!s || typeof s !== "object") continue;
    let id = slug(s.id) || slug(s.name) || `s${i + 1}`;
    while (seen.has(id)) id += "-2";
    seen.add(id);
    const chords = cleanChords(s.chords);
    out.push({ id, name: str(s.name, id).slice(0, 24) || id, bars: clamp(Math.round(num(s.bars, 4)), 1, 256), energy: clamp(Math.round(num(s.energy, DEFAULT_ENERGY)), 0, 100), ...(chords ? { chords } : {}) });
  }
  return out.length ? out : [{ id: "loop", name: "Loop", bars: 8, energy: DEFAULT_ENERGY }];
}

// A section's chord map (Deconstruct reads it off the source track): short symbols, in order, optional.
function cleanChords(list) {
  if (!Array.isArray(list)) return null;
  const out = list.map((c) => str(c).trim().slice(0, 12)).filter(Boolean).slice(0, 32);
  return out.length ? out : null;
}

// A layer's groove: swing 0..1 (the same value as layer.swing, which playback applies), strum and humanize in ms.
function cleanGroove(raw, layerSwing) {
  const g = raw && typeof raw === "object" ? raw : {};
  let sw = num(layerSwing, num(g.swing, 0));
  if (sw > 1) sw /= 100;
  return { swing: clamp(sw, 0, 1), strumMs: clamp(num(g.strumMs, 0), 0, 120), humanizeMs: clamp(num(g.humanizeMs, 0), 0, 60) };
}

// A well-formed IR from anything (old saves, model output). Never throws.
export function normalize(raw) {
  const ir = raw && typeof raw === "object" ? raw : {};
  const layers = [];
  const ids = new Set();
  for (const [i, l] of (Array.isArray(ir.layers) ? ir.layers : []).entries()) {
    const c = cleanLayer(l, i);
    while (ids.has(c.id)) c.id += "-2";
    ids.add(c.id); layers.push(c);
  }
  const xray = cleanXray(ir.xray);
  const atmosphere = cleanAtmosphere(ir.atmosphere);
  return {
    id: str(ir.id) || `song-${Date.now().toString(36)}`,
    title: str(ir.title, "Untitled Vibe").slice(0, 80) || "Untitled Vibe",
    bpm: clamp(Math.round(num(ir.bpm, 90) * 10) / 10, 40, 220),
    key: str(ir.key, "A minor").slice(0, 24) || "A minor",
    meter: /^\s*\d+\s*\/\s*\d+\s*$/.test(str(ir.meter)) ? str(ir.meter).replace(/\s/g, "") : "4/4",
    vibeDna: str(ir.vibeDna).slice(0, 1200),
    lyrics: str(ir.lyrics).slice(0, 8000),
    sections: cleanSections(ir.sections),
    layers,
    stemSet: cleanStemSet(ir.stemSet),
    mixSource: ["draft", "stem"].includes(ir.mixSource) ? ir.mixSource : "all",
    bus: normalizeBus(ir.bus),
    ...(xray ? { xray } : {}),
    ...(atmosphere ? { atmosphere } : {}),
  };
}

// ---------------------------------------------------------------- Deconstruct X-Ray
// What Deconstruct learned about a source track, kept compact for localStorage: no raw beat or per-bar chord lists,
// only per-section chords, a 64-point energy curve per stem, the listener's analysis and the DNA markdown.
const XRAY_TEXT = ["backend", "summary", "why_it_hits", "instrumentation", "arrangement_arc", "production_secrets", "genre"];
const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] != null) return o[k]; return undefined; };
const curve = (list, max = 256) => (Array.isArray(list) ? list.slice(0, max).map((v) => +clamp(num(v, 0), 0, 1).toFixed(3)) : []);
const strMap = (o, max = 12) => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).filter(([k, v]) => k && v != null && typeof v !== "object").slice(0, max).map(([k, v]) => [str(k).slice(0, 24), str(v).slice(0, 48)]));

export function cleanXray(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const ec = pick(raw, "energyCurve", "energy_curve");
  const energyCurve = ec && typeof ec === "object" && Array.isArray(ec.total) ? {
    points: clamp(Math.round(num(ec.points, ec.total.length)), 0, 256),
    total: curve(ec.total),
    stems: Object.fromEntries(Object.entries(ec.stems && typeof ec.stems === "object" ? ec.stems : {}).slice(0, 8).map(([k, v]) => [str(k).slice(0, 24), curve(v)])),
  } : null;
  const a = raw.analysis && typeof raw.analysis === "object" ? raw.analysis : null;
  const analysis = a ? {
    ...Object.fromEntries(XRAY_TEXT.map((k) => [k, str(a[k]).slice(0, k === "backend" || k === "genre" ? 60 : 2400)])),
    mood_tags: (Array.isArray(a.mood_tags) ? a.mood_tags : []).map((t) => str(t).trim().slice(0, 32)).filter(Boolean).slice(0, 12),
  } : null;
  const sections = pick(raw, "sectionsSummary", "sections");
  const fallbacks = (Array.isArray(raw.fallbacks) ? raw.fallbacks : []).filter((f) => f && typeof f === "object").slice(0, 12)
    .map((f) => ({ stage: str(f.stage).slice(0, 24), from: str(f.from).slice(0, 48), to: str(f.to).slice(0, 48), reason: str(f.reason).slice(0, 300) }));
  return {
    jobId: str(pick(raw, "jobId", "job_id")).slice(0, 64),
    sourceTitle: str(pick(raw, "sourceTitle", "title")).slice(0, 120),
    sourceFilename: str(pick(raw, "sourceFilename", "source_filename")).slice(0, 160),
    durationSec: clamp(num(pick(raw, "durationSec", "duration_sec"), 0), 0, 3600),
    beatOffsetSec: clamp(num(pick(raw, "beatOffsetSec", "beat_offset_sec"), 0), 0, 60),
    modelsUsed: strMap(pick(raw, "modelsUsed", "models_used")),
    fallbacks,
    warnings: (Array.isArray(raw.warnings) ? raw.warnings : []).map((w) => str(w).slice(0, 240)).filter(Boolean).slice(0, 12),
    sectionsSummary: (Array.isArray(sections) ? sections : []).filter((s) => s && typeof s === "object").slice(0, 64).map((s, i) => {
      const chords = cleanChords(s.chords);
      return { id: slug(s.id) || slug(s.name) || `s${i + 1}`, name: str(s.name, s.label || `Part ${i + 1}`).slice(0, 24), bars: clamp(Math.round(num(s.bars, 0)), 0, 256), energy: clamp(Math.round(num(s.energy, DEFAULT_ENERGY)), 0, 100), chords: chords || [] };
    }),
    energyCurve,
    analysis,
    dnaMarkdown: str(pick(raw, "dnaMarkdown", "dna_markdown")).slice(0, 16000),
    dnaSavedId: str(pick(raw, "dnaSavedId", "dna_saved_id")).slice(0, 64) || null,
  };
}

const STEM_ORDER = ["vocals", "drums", "bass", "guitar", "piano", "other"];
const titleWord = (s) => str(s).replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// A fresh Song IR from a finished Deconstruct job: the 6 separated stems as audio lanes that play the real track,
// then the transcribed MIDI as editable draft layers, muted so nothing doubles the stems until someone unmutes one.
// MIDI arrives in beats at xray.bpm from audio time 0; when the IR's BPM is rounded, notes are rescaled so every
// note still lands on the same second of the audio.
export function buildDeconstructedSong(xray, stemEntries = null, { jobId = "" } = {}) {
  const x = xray && typeof xray === "object" ? xray : {};
  const rawBpm = num(x.bpm, 120);
  const bpm = clamp(Math.round(rawBpm * 10) / 10, 40, 220);
  const scale = rawBpm > 0 ? bpm / rawBpm : 1;
  const id = str(jobId || x.job_id || x.jobId).slice(0, 64);
  const duration = clamp(num(x.duration_sec, 0), 0, 3600);
  const entries = Array.isArray(stemEntries) && stemEntries.length ? stemEntries
    : (Array.isArray(x.stems) ? x.stems : []).map((s) => ({ ...s, url: id ? `/api/vibe/deconstruct/${encodeURIComponent(id)}/stems/${encodeURIComponent(s.name)}` : "", flac_url: id ? `/api/vibe/deconstruct/${encodeURIComponent(id)}/stems/${encodeURIComponent(s.name)}?format=flac` : "" }));
  const rank = (n) => { const i = STEM_ORDER.indexOf(str(n).toLowerCase()); return i < 0 ? STEM_ORDER.length : i; };
  const stems = entries.filter((e) => e && e.name && e.url).sort((a, b) => rank(a.name) - rank(b.name)).map((e) => ({
    id: `stem-${slug(e.name)}`, name: titleWord(e.name), sourceMode: "stem", kind: "stem",
    stemUrl: str(e.url), flacUrl: str(e.flac_url ?? e.flacUrl), stemName: str(e.name), jobId: id, duration,
    peakDb: num(e.peak_db ?? e.peakDb, null), rmsDb: num(e.rms_db ?? e.rmsDb, null), volume: 0.85,
    muted: num(e.active_ratio ?? e.activeRatio, 1) < 0.02,
  }));
  const midi = (Array.isArray(x.midi_layers) ? x.midi_layers : []).filter((m) => m && typeof m === "object").map((m) => ({
    id: m.id, name: m.name, role: m.role, instrument: m.instrument, drumKit: m.drumKit, sourceMode: "draft", muted: true,
    notes: (Array.isArray(m.notes) ? m.notes : []).map((n) => ({ ...n, start: num(n?.start, 0) * scale, dur: num(n?.dur, 0) * scale })),
    drumHits: (Array.isArray(m.drumHits) ? m.drumHits : []).map((h) => ({ ...h, step: Math.round(num(h?.step, 0) * scale) })),
  }));
  const sections = (Array.isArray(x.sections) ? x.sections : []).map((s) => ({ id: s.id, name: s.name, bars: s.bars, energy: s.energy, chords: s.chords }));
  return normalize({
    id: `song-${Date.now().toString(36)}`,
    title: str(x.title).trim() || "Deconstructed Track",
    bpm, key: str(x.key).trim() || "A minor", meter: str(x.meter).trim() || "4/4",
    sections, layers: [...stems, ...midi], mixSource: "all",
    xray: {
      jobId: id, sourceTitle: x.title, sourceFilename: x.source_filename, durationSec: duration, beatOffsetSec: x.beat_offset_sec,
      modelsUsed: x.models_used, fallbacks: x.fallbacks, warnings: x.warnings, sectionsSummary: x.sections,
      energyCurve: x.energy_curve, analysis: x.analysis, dnaMarkdown: x.dna_markdown, dnaSavedId: null,
    },
  });
}

// The last Demucs split of this project's studio track: every stem, loaded or not.
function cleanStemSet(raw) {
  if (!raw || typeof raw !== "object" || !raw.sessionId || !Array.isArray(raw.stems)) return null;
  return {
    sessionId: str(raw.sessionId).slice(0, 64), title: str(raw.title).slice(0, 120), duration: clamp(num(raw.duration, 0), 0, 3600),
    stems: raw.stems.filter((x) => x && x.name && x.url).slice(0, 12).map((x) => ({ name: str(x.name).slice(0, 24), url: str(x.url).slice(0, 300), active: Boolean(x.active), peakDb: num(x.peakDb ?? x.peak_db, null), rmsDb: num(x.rmsDb ?? x.rms_db, null) })),
  };
}

// Song length in beats including studio stems that run past the arranged sections.
export function timelineBeats(ir) {
  const stemSec = Math.max(0, ...ir.layers.filter(isStem).map((l) => (l.offsetSec || 0) + (l.duration || 0)));
  return Math.max(totalBeats(ir), (stemSec * ir.bpm) / 60);
}

// Repeat a pattern written from 0 through [0, spanLen). Notes are cut at the span end.
function tileNotes(notes, patternBeats, spanLen) {
  if (!(patternBeats > 0)) return notes.filter((n) => n.start < spanLen).map((n) => ({ ...n, dur: Math.min(n.dur, spanLen - n.start) }));
  const base = notes.filter((n) => n.start < patternBeats);
  const out = [];
  for (let off = 0; off < spanLen - 1e-9; off += patternBeats) {
    for (const n of base) {
      const start = off + n.start;
      if (start >= spanLen - 1e-9) continue;
      out.push({ ...n, start, dur: Math.min(n.dur, spanLen - start) });
    }
  }
  return out;
}
function tileHits(hits, patternSteps, spanSteps) {
  if (!(patternSteps > 0)) return hits.filter((h) => h.step < spanSteps);
  const base = hits.filter((h) => h.step < patternSteps);
  const out = [];
  for (let off = 0; off < spanSteps; off += patternSteps) for (const h of base) if (off + h.step < spanSteps) out.push({ ...h, step: off + h.step });
  return out;
}

const layerLabel = (l) => (isDrumLayer(l) ? DRUM_KIT_MAP[l.drumKit]?.label : INSTRUMENT_MAP[l.instrument]?.label) || l.instrument;

// ---------------------------------------------------------------- transform helpers
const EPS = 1e-9;
const signed = (n) => (n > 0 ? `+${n}` : String(n));
const byStart = (a, b) => a.start - b.start || a.pitch - b.pitch;
const byStep = (a, b) => a.step - b.step || a.drum.localeCompare(b.drum);

// A section by id, or by its name in any case.
export function findSection(ir, ref) {
  const q = str(ref).trim();
  if (!q) return null;
  return sectionSpans(ir).find((s) => s.id === slug(q)) || sectionSpans(ir).find((s) => s.name.toLowerCase() === q.toLowerCase()) || null;
}

// The time span an op works on, in beats: a section, a bar range (startBar inclusive, endBar exclusive, 0-based),
// or the whole song. Throws on a section that does not exist, so nothing lands in the wrong place.
function opSpan(ir, op) {
  if (op.sectionId != null && op.sectionId !== "") {
    const s = findSection(ir, op.sectionId);
    if (!s) throw new Error("no such section");
    return { start: s.start, end: s.end, name: s.name, whole: false };
  }
  const bpb = meterBeats(ir.meter), total = totalBeats(ir);
  if (op.startBar != null || op.endBar != null) {
    const a = clamp(num(op.startBar, 0), 0, totalBars(ir)) * bpb, b = clamp(num(op.endBar, totalBars(ir)), 0, totalBars(ir)) * bpb;
    if (!(b > a)) throw new Error("empty bar range");
    return { start: a, end: b, name: `bars ${a / bpb + 1}-${b / bpb}`, whole: false };
  }
  return { start: 0, end: total, name: "", whole: true };
}
const noteIn = (n, sp) => n.start >= sp.start - EPS && n.start < sp.end - EPS;
const hitIn = (h, sp) => h.step >= Math.round(sp.start * 4) && h.step < Math.round(sp.end * 4);

// Same drum on the same step once (the louder one stays).
function dedupeHits(hits) {
  const m = new Map();
  for (const h of hits) { const k = `${h.step}:${h.drum}`; const prev = m.get(k); if (!prev || h.vel > prev.vel) m.set(k, h); }
  return [...m.values()].sort(byStep);
}

// Small deterministic noise in [-1, 1], so the same humanize gives the same result on every replay of a patch.
function noise(seed) {
  let h = 2166136261;
  for (const c of seed) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15;
  return ((h >>> 0) / 4294967295) * 2 - 1;
}

// Grid as a beat length: "1/16" is a sixteenth note (0.25 beat), "1/12" an eighth-note triplet; a number is beats.
function gridBeats(g) {
  if (g == null || g === "") return 0.25;
  const m = str(g).trim().match(/^1\s*\/\s*(\d+(?:\.\d+)?)$/);
  const v = m ? 4 / Number(m[1]) : num(g, NaN);
  if (!(v > 0)) throw new Error("bad grid");
  return clamp(v, 1 / 64, 16);
}

// Key moved by semitones, spelled with the fewest accidentals for its mode.
const SPELL_MAJOR = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
const SPELL_MINOR = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"];
const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
export function transposeKey(key, semitones) {
  const { tonic, acc, mode } = keyParts(key);
  const pc = (((PC[tonic] + (acc === "#" ? 1 : acc === "b" ? -1 : 0) + Math.round(semitones)) % 12) + 12) % 12;
  return `${(mode === "minor" ? SPELL_MINOR : SPELL_MAJOR)[pc]} ${mode}`;
}

// Rebuild every draft and drum layer after the section list changed. `plan` is the new section list, each entry
// { section, src } where src is the old span it came from (null for a new, empty section). Each section keeps its
// own notes; a note tail is cut at its section end when that section shrank or is followed by a different one.
function remapSections(ir, plan) {
  const bpb = meterBeats(ir.meter);
  const oldSpans = sectionSpans(ir), oldTotal = totalBeats(ir);
  let at = 0;
  const moves = plan.map((e, i) => {
    const len = e.section.bars * bpb;
    const m = { src: e.src, start: at, len };
    if (e.src) {
      const oldNext = oldSpans[oldSpans.findIndex((s) => s.id === e.src.id) + 1]?.id ?? null;
      const newNext = plan[i + 1]?.src?.id ?? (plan[i + 1] ? "#new" : null);
      m.cut = len < e.src.end - e.src.start - EPS || oldNext !== newNext;
    }
    at += len;
    return m;
  });
  const newTotal = at, tail = newTotal - oldTotal;
  for (const l of ir.layers) {
    if (isStem(l)) continue;
    if (isDrumLayer(l)) {
      const out = [];
      for (const h of l.drumHits) {
        if (h.step >= Math.round(oldTotal * 4)) { out.push({ ...h, step: h.step + Math.round(tail * 4) }); continue; }
        const m = moves.find((x) => x.src && hitIn(h, x.src));
        if (!m) continue;
        const rel = h.step - Math.round(m.src.start * 4);
        if (rel < Math.round(m.len * 4)) out.push({ ...h, step: Math.round(m.start * 4) + rel });
      }
      l.drumHits = dedupeHits(out);
    } else {
      const out = [];
      for (const n of l.notes) {
        if (n.start >= oldTotal - EPS) { out.push({ ...n, start: n.start + tail }); continue; }
        const m = moves.find((x) => x.src && noteIn(n, x.src));
        if (!m) continue;
        const rel = n.start - m.src.start;
        if (rel >= m.len - EPS) continue;
        out.push({ ...n, start: m.start + rel, dur: m.cut ? Math.min(n.dur, m.len - rel) : n.dur });
      }
      l.notes = out.sort(byStart);
    }
  }
  ir.sections = plan.map((e) => e.section);
}

// Does a locked layer hold anything inside [start, end)? Used before an edit that would delete it.
function lockedContentIn(ir, sp) {
  return ir.layers.filter((l) => l.locked && !isStem(l) && (isDrumLayer(l) ? l.drumHits.some((h) => hitIn(h, sp)) : l.notes.some((n) => noteIn(n, sp))));
}

// Default sound for a generated part when the op names none.
const VOICING_INSTRUMENT = { piano: "piano", felt: "felt", guitar_strum: "pluck", arpeggio: "harp", pad: "juno", power_chords: "rock_guitar", staccato_funk: "eguitar" };
const BASS_INSTRUMENT = { root: "rockbass", eighth_rock: "rockbass", walking: "funkbass", house: "synthbass", sub_duck: "sub808", post_punk: "rockbass" };
const STYLE_KIT = { jrock: "rock", post_punk: "rock", stadium_90s: "rock", lofi: "lofi", house: "house", trap: "trap808", metal: "metal", pop: "rock", boom_bap: "lofi", dnb: "dnb", jazz: "jazz", cinematic: "rock" };
// Every channel FX key set_layer_fx passes to normalizeFx (the classic seven plus the FX Rack modules).
const LAYER_FX_KEYS = ["pan", "reverb", "drive", "chorus", "delay", "tone", "sustain", "eqLow", "eqMid", "eqHigh", "punch", "comp", "lofi", "width", "reverbType"];
const PIECE_KEYS = ["kit", ...Object.keys(PIECE_NUM), "muted", "solo", "customSampleId"];
const titleCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);
// Focus Selection: ops that edit a layer, and ops that work on a time span. With a focused layer the first are kept
// inside it; a span op that names no span takes the focused section.
const FOCUS_LAYER_OPS = new Set(["upsert_layer", "patch_section", "set_instrument", "remove_layer", "set_layer_fx", "set_drum_piece", "set_synth_patch",
  "apply_chord_progression", "generate_bassline", "generate_drum_groove", "clear_section", "copy_section", "transpose", "scale_time", "shift_notes",
  "adjust_velocity", "quantize", "apply_groove", "duplicate_layer", "split_layer_by_pitch"]);
const FOCUS_SPAN_OPS = new Set(["transpose", "scale_time", "shift_notes", "adjust_velocity", "quantize", "apply_groove", "apply_chord_progression", "generate_bassline", "generate_drum_groove"]);
const isAllRef = (v) => v == null || v === "" || str(v).toLowerCase() === "all";

// Apply a song-patch. Returns { ir, applied, skipped, badges, message }. The input IR is not mutated.
export function applyPatch(input, patch) {
  let ir = normalize(clone(input));
  const p = patch && typeof patch === "object" ? patch : {};
  const ops = Array.isArray(p.ops) ? p.ops : Array.isArray(p) ? p : [];
  const override = p.overrideLocked === true;
  const applied = [], skipped = [], badges = [];
  let message = str(p.message).slice(0, 140);
  const find = (id) => ir.layers.find((l) => l.id === slug(id));
  const guard = (layer, op) => {
    if (layer?.locked && !override) { skipped.push({ op: op.op, layerId: layer.id, reason: "locked" }); badges.push({ kind: "lock", text: `Kept ${layer.name}` }); return false; }
    return true;
  };
  // The layers an op edits: one by id, or every draft/drum layer when layerId is missing or "all" (`melodic` keeps
  // only note layers). Locked layers are kept and reported; studio audio has no notes to edit.
  const targets = (op, { melodic = false } = {}) => {
    const all = op.layerId == null || op.layerId === "" || str(op.layerId).toLowerCase() === "all";
    if (all) return ir.layers.filter((l) => !isStem(l) && !(melodic && isDrumLayer(l))).filter((l) => guard(l, op));
    const l = find(op.layerId);
    if (!l) throw new Error("no such layer");
    if (isStem(l)) throw new Error("studio audio has no notes");
    if (melodic && isDrumLayer(l)) throw new Error("drum layer has no pitches");
    return guard(l, op) ? [l] : [];
  };
  const uniqueId = (base) => { let id = slug(base) || "layer"; while (ir.layers.some((l) => l.id === id)) id = `${id}-2`.slice(-40); return id; };
  // Where a generator writes: the named layer (undefined when it does not exist yet, null when locked).
  const generatorTarget = (op, kind) => {
    const l = op.layerId != null && op.layerId !== "" ? find(op.layerId) : undefined;
    if (!l) return undefined;
    if (isStem(l)) throw new Error("studio audio has no notes");
    if ((kind === "drums") !== isDrumLayer(l)) throw new Error(kind === "drums" ? "not a drum layer" : "drum layer has no pitches");
    return guard(l, op) ? l : null;
  };
  // A new layer for a generated part, with an instrument (or kit) that suits the voicing or style.
  const addGeneratedLayer = (op, kind, style) => {
    const role = kind === "drums" ? "drums" : kind === "bass" ? "bass" : "chords";
    const raw = kind === "drums"
      ? { role, instrument: "drums", drumKit: DRUM_KIT_MAP[op.drumKit] ? op.drumKit : STYLE_KIT[style] }
      : { role, instrument: op.instrument ? normalizeInstrument(op.instrument) : (kind === "bass" ? BASS_INSTRUMENT : VOICING_INSTRUMENT)[style] };
    const defaultName = kind === "drums"
      ? (DRUM_KIT_MAP[raw.drumKit]?.label ? `${DRUM_KIT_MAP[raw.drumKit].label} Drums`.replace(/\s+Drums\s+Drums$/i, " Drums") : "Studio Drums")
      : (INSTRUMENT_MAP[raw.instrument]?.label || (kind === "bass" ? "Bass" : "Chords"));
    const layer = cleanLayer({ ...raw, id: uniqueId(op.layerId || op.name || role), name: str(op.name).trim() || defaultName, volume: op.volume }, ir.layers.length);
    ir.layers.push(layer);
    return layer;
  };
  // The Focus Selection boundary (patch._focus): an op aimed at another layer is skipped, one aimed at "all" or at no
  // layer is narrowed to the focused one. overrideFocus lifts the boundary; without _focus nothing changes.
  const focus = p._focus && typeof p._focus === "object" && p.overrideFocus !== true ? p._focus : null;
  const focusLayer = focus && !isAllRef(focus.layerId) ? slug(focus.layerId) : "";
  const focusSection = focus && focus.sectionId != null && focus.sectionId !== "" ? str(focus.sectionId) : "";
  const withinFocus = (op) => {
    if (!focusLayer || !FOCUS_LAYER_OPS.has(op.op)) return op;
    let ref, scoped = op;
    if (op.op === "upsert_layer") {
      const raw = op.layer && typeof op.layer === "object" ? op.layer : op;
      ref = slug(raw.id) || slug(raw.name);
      if (!ref) { skipped.push({ op: op.op, reason: "outside focus selection" }); return null; }
    } else {
      ref = op.layerId ?? (typeof op.layer === "string" ? op.layer : undefined);
      if (isAllRef(ref)) { scoped = { ...op, layerId: focusLayer }; ref = focusLayer; }
    }
    if (slug(ref) !== focusLayer) { skipped.push({ op: op.op, layerId: str(ref), reason: "outside focus selection" }); return null; }
    const hasSpan = (op.sectionId != null && op.sectionId !== "") || op.startBar != null || op.endBar != null;
    if (focusSection && !hasSpan && (FOCUS_SPAN_OPS.has(op.op) || op.op === "patch_section" || op.op === "clear_section") && findSection(ir, focusSection)) {
      scoped = { ...scoped, sectionId: focusSection };
    }
    return scoped;
  };

  for (const raw of ops) {
    if (!raw || typeof raw !== "object") continue;
    const op = withinFocus(raw);
    if (!op) continue;
    try {
      switch (op.op) {
        case "set_meta": {
          const before = ir;
          const next = { ...ir };
          for (const k of ["bpm", "key", "meter", "title", "vibeDna", "lyrics"]) if (op[k] !== undefined) next[k] = op[k];
          if (Array.isArray(op.sections)) next.sections = op.sections;
          ir = normalize(next);
          if (ir.bpm !== before.bpm) badges.push({ kind: "meta", text: `${ir.bpm} BPM` });
          if (ir.key !== before.key) badges.push({ kind: "meta", text: ir.key });
          if (ir.meter !== before.meter) badges.push({ kind: "meta", text: ir.meter });
          if (ir.lyrics !== before.lyrics) badges.push({ kind: "meta", text: ir.lyrics.trim() ? "Lyrics" : "Lyrics cleared" });
          if (Array.isArray(op.sections)) badges.push({ kind: "meta", text: `${ir.sections.length} ${ir.sections.length === 1 ? "section" : "sections"}` });
          applied.push(op); break;
        }
        case "upsert_layer": {
          const raw = op.layer && typeof op.layer === "object" ? op.layer : op;
          const id = slug(raw.id) || slug(raw.name);
          const existing = id ? find(id) : null;
          if (existing && !guard(existing, op)) break;
          const merged = existing ? { ...existing, ...raw, id: existing.id } : { ...raw, id: id || undefined };
          if (existing && isStem(existing)) Object.assign(merged, { sourceMode: "stem", stemUrl: existing.stemUrl, stemName: existing.stemName, sessionId: existing.sessionId, duration: existing.duration });
          if (existing && !override) merged.locked = existing.locked;
          if (existing) { merged.muted = raw.muted ?? existing.muted; merged.solo = raw.solo ?? existing.solo; }
          let layer = cleanLayer(merged, ir.layers.length);
          const loopBars = num(op.loopBars ?? raw.loopBars, 0);
          if (loopBars > 0) {
            const bpb = meterBeats(ir.meter);
            if (isDrumLayer(layer)) layer.drumHits = tileHits(layer.drumHits, Math.round(loopBars * bpb * 4), Math.round(totalBeats(ir) * 4));
            else layer.notes = tileNotes(layer.notes, loopBars * bpb, totalBeats(ir));
          }
          if (existing) ir.layers[ir.layers.indexOf(existing)] = layer; else ir.layers.push(layer);
          badges.push(existing ? { kind: "edit", text: `${layer.name}`, layerId: layer.id } : { kind: "add", text: `${layer.name} · ${layerLabel(layer)}`, layerId: layer.id });
          applied.push(op); break;
        }
        case "patch_section": {
          const layer = find(op.layerId);
          const span = findSection(ir, op.sectionId);
          if (!layer || !span) { skipped.push({ op: op.op, layerId: op.layerId, reason: !layer ? "no such layer" : "no such section" }); break; }
          if (!guard(layer, op)) break;
          const len = span.end - span.start;
          const loopBeats = num(op.loopBars, 0) * meterBeats(ir.meter);
          if (isDrumLayer(layer)) {
            const s0 = Math.round(span.start * 4), s1 = Math.round(span.end * 4);
            const hits = tileHits((Array.isArray(op.drumHits) ? op.drumHits : []).map(cleanHit).filter(Boolean), Math.round(loopBeats * 4), s1 - s0);
            layer.drumHits = [...layer.drumHits.filter((h) => h.step < s0 || h.step >= s1), ...hits.map((h) => ({ ...h, step: h.step + s0 }))].sort((a, b) => a.step - b.step);
          } else {
            const notes = tileNotes((Array.isArray(op.notes) ? op.notes : []).map(cleanNote).filter(Boolean), loopBeats, len);
            layer.notes = [...layer.notes.filter((n) => n.start < span.start - 1e-9 || n.start >= span.end - 1e-9), ...notes.map((n) => ({ ...n, start: n.start + span.start }))].sort((a, b) => a.start - b.start);
          }
          badges.push({ kind: "edit", text: `${layer.name} · ${span.name}`, layerId: layer.id });
          applied.push(op); break;
        }
        case "set_instrument": {
          const layer = find(op.layerId);
          if (!layer) { skipped.push({ op: op.op, layerId: op.layerId, reason: "no such layer" }); break; }
          if (!guard(layer, op)) break;
          if (isDrumLayer(layer)) { if (DRUM_KIT_MAP[op.drumKit]) layer.drumKit = op.drumKit; }
          else if (op.instrument) layer.instrument = normalizeInstrument(op.instrument);
          badges.push({ kind: "edit", text: `${layer.name} · ${layerLabel(layer)}`, layerId: layer.id });
          applied.push(op); break;
        }
        case "remove_layer": {
          const layer = find(op.layerId);
          if (!layer) { skipped.push({ op: op.op, layerId: op.layerId, reason: "no such layer" }); break; }
          if (!guard(layer, op)) break;
          ir.layers = ir.layers.filter((l) => l !== layer);
          badges.push({ kind: "remove", text: layer.name });
          applied.push(op); break;
        }
        case "set_lyrics": {
          const before = ir.lyrics;
          ir = normalize({ ...ir, lyrics: op.lyrics });
          if (ir.lyrics !== before) badges.push({ kind: "meta", text: ir.lyrics.trim() ? "Lyrics" : "Lyrics cleared" });
          applied.push(op); break;
        }
        case "transpose": {
          const semi = Math.round(num(op.semitones, 0));
          if (!semi) throw new Error("semitones must be a non-zero integer");
          const sp = opSpan(ir, op);
          const list = targets(op, { melodic: true });
          for (const l of list) {
            l.notes = l.notes.map((n) => (noteIn(n, sp) ? { ...n, pitch: clamp(n.pitch + semi, 0, 127) } : n));
            badges.push({ kind: "edit", text: `${l.name} · ${signed(semi)} semitones${sp.name ? ` ${sp.name}` : ""}`, layerId: l.id });
          }
          const all = op.layerId == null || op.layerId === "" || str(op.layerId).toLowerCase() === "all";
          // The key follows only when every note moved: a locked melody left behind would contradict a new key.
          const heldBack = ir.layers.some((l) => !isStem(l) && !isDrumLayer(l) && l.notes.length && !list.includes(l));
          if (all && sp.whole && op.updateKey !== false) {
            if (heldBack) skipped.push({ op: op.op, reason: `key kept at ${ir.key}: a locked layer did not move` });
            else { ir.key = transposeKey(ir.key, semi); badges.push({ kind: "meta", text: ir.key }); }
          }
          if (!list.length && !(all && sp.whole)) break;
          applied.push(op); break;
        }
        case "scale_time": {
          const f = num(op.factor, NaN);
          if (!(f > 0)) throw new Error("factor must be positive");
          const factor = clamp(f, 1 / 16, 16);
          const sp = opSpan(ir, op);
          const list = targets(op);
          for (const l of list) {
            if (isDrumLayer(l)) {
              const s0 = Math.round(sp.start * 4), s1 = Math.round(sp.end * 4);
              const moved = l.drumHits.filter((h) => hitIn(h, sp)).map((h) => ({ ...h, step: s0 + Math.round((h.step - s0) * factor) })).filter((h) => h.step < s1);
              l.drumHits = dedupeHits([...l.drumHits.filter((h) => !hitIn(h, sp)), ...moved]);
            } else {
              const moved = l.notes.filter((n) => noteIn(n, sp)).map((n) => ({ ...n, start: sp.start + (n.start - sp.start) * factor, dur: n.dur * factor }))
                .filter((n) => n.start < sp.end - EPS).map((n) => ({ ...n, dur: Math.max(1 / 64, Math.min(n.dur, sp.end - n.start)) }));
              l.notes = [...l.notes.filter((n) => !noteIn(n, sp)), ...moved].sort(byStart);
            }
            badges.push({ kind: "edit", text: `${l.name} · ${factor > 1 ? "half" : "double"}-time x${+factor.toFixed(3)}${sp.name ? ` ${sp.name}` : ""}`, layerId: l.id });
          }
          if (list.length) applied.push(op); break;
        }
        case "shift_notes": {
          const beats = op.beats != null ? num(op.beats, NaN) : num(op.steps, NaN) / 4;
          if (!Number.isFinite(beats) || !beats) throw new Error("beats or steps must be a non-zero number");
          const sp = opSpan(ir, op);
          const list = targets(op);
          for (const l of list) {
            if (isDrumLayer(l)) {
              const d = Math.round(beats * 4), s0 = Math.round(sp.start * 4), s1 = Math.round(sp.end * 4);
              const moved = l.drumHits.filter((h) => hitIn(h, sp)).map((h) => ({ ...h, step: h.step + d })).filter((h) => h.step >= s0 && h.step < s1);
              l.drumHits = dedupeHits([...l.drumHits.filter((h) => !hitIn(h, sp)), ...moved]);
            } else {
              const moved = l.notes.filter((n) => noteIn(n, sp)).map((n) => ({ ...n, start: n.start + beats }))
                .filter((n) => n.start >= sp.start - EPS && n.start < sp.end - EPS).map((n) => ({ ...n, dur: Math.max(1 / 64, Math.min(n.dur, sp.end - n.start)) }));
              l.notes = [...l.notes.filter((n) => !noteIn(n, sp)), ...moved].sort(byStart);
            }
            badges.push({ kind: "edit", text: `${l.name} · shift ${signed(+beats.toFixed(3))} beats${sp.name ? ` ${sp.name}` : ""}`, layerId: l.id });
          }
          if (list.length) applied.push(op); break;
        }
        case "adjust_velocity": {
          const scale = num(op.scale, null), delta = num(op.delta, null), from = num(op.fromVel, null), to = num(op.toVel, null);
          const human = clamp(num(op.humanize, 0), 0, 1);
          const ramp = from != null && to != null;
          if (scale == null && delta == null && !ramp && !human) throw new Error("give scale, delta, fromVel and toVel, or humanize");
          const sp = opSpan(ir, op);
          const len = Math.max(EPS, sp.end - sp.start);
          const list = targets(op);
          const vel = (v, t, seed) => {
            if (ramp) v = from + (to - from) * clamp(t, 0, 1);
            if (scale != null) v *= scale;
            if (delta != null) v += delta;
            if (human) v += noise(`v${seed}`) * 12 * human;
            return clamp(Math.round(v), 1, 127);
          };
          for (const l of list) {
            if (isDrumLayer(l)) {
              l.drumHits = l.drumHits.map((h, i) => (hitIn(h, sp) ? { ...h, vel: vel(h.vel, (h.step / 4 - sp.start) / len, `${l.id}:${i}`) } : h));
            } else {
              l.notes = l.notes.map((n, i) => {
                if (!noteIn(n, sp)) return n;
                const seed = `${l.id}:${i}:${n.start}:${n.pitch}`;
                const start = human ? clamp(n.start + noise(`t${seed}`) * 0.03 * human, sp.start, sp.end - 1 / 64) : n.start;
                return { ...n, start: Math.max(0, start), vel: vel(n.vel, (n.start - sp.start) / len, seed) };
              }).sort(byStart);
            }
            const what = ramp ? `${Math.round(from)}-${Math.round(to)} vel` : human && scale == null && delta == null ? "humanize" : "velocity";
            badges.push({ kind: "edit", text: `${l.name} · ${what}${sp.name ? ` ${sp.name}` : ""}`, layerId: l.id });
          }
          if (list.length) applied.push(op); break;
        }
        case "quantize": {
          const g = gridBeats(op.grid);
          const strength = clamp(num(op.strength, 1), 0, 1);
          const sp = opSpan(ir, op);
          const list = targets(op);
          for (const l of list) {
            if (isDrumLayer(l)) {
              const gs = g * 4;
              if (gs > 1 + EPS) l.drumHits = dedupeHits(l.drumHits.map((h) => (hitIn(h, sp) ? { ...h, step: Math.max(0, Math.round(h.step + (Math.round(h.step / gs) * gs - h.step) * strength)) } : h)));
            } else {
              l.notes = l.notes.map((n) => (noteIn(n, sp) ? { ...n, start: Math.max(0, n.start + (Math.round(n.start / g) * g - n.start) * strength) } : n)).sort(byStart);
            }
            badges.push({ kind: "edit", text: `${l.name} · quantize${sp.name ? ` ${sp.name}` : ""}`, layerId: l.id });
          }
          if (list.length) applied.push(op); break;
        }
        case "duplicate_layer": {
          const src = find(op.layerId);
          if (!src) throw new Error("no such layer");
          if (isStem(src)) throw new Error("studio audio cannot be duplicated");
          const copy = clone(src);
          copy.id = uniqueId(op.newId || op.name || `${src.id}-copy`);
          copy.name = str(op.name, `${src.name} Copy`).slice(0, 40) || `${src.name} Copy`;
          copy.locked = false; copy.solo = false; copy.muted = false;
          if (isDrumLayer(src)) { if (DRUM_KIT_MAP[op.drumKit]) copy.drumKit = op.drumKit; }
          else {
            if (op.instrument) copy.instrument = normalizeInstrument(op.instrument);
            const semi = Math.round(num(op.transpose, 0));
            if (semi) copy.notes = copy.notes.map((n) => ({ ...n, pitch: clamp(n.pitch + semi, 0, 127) }));
          }
          if (op.volume != null) copy.volume = clamp(num(op.volume, copy.volume), 0, 1);
          const layer = cleanLayer(copy, ir.layers.length);
          ir.layers.splice(ir.layers.indexOf(src) + 1, 0, layer);
          badges.push({ kind: "add", text: `${layer.name} · ${layerLabel(layer)}`, layerId: layer.id });
          applied.push(op); break;
        }
        case "split_layer_by_pitch": {
          const src = find(op.layerId);
          if (!src) throw new Error("no such layer");
          if (isStem(src) || isDrumLayer(src)) throw new Error("only a note layer can be split by pitch");
          const keep = op.keepOriginal === true;
          if (!keep && !guard(src, op)) break;
          const at = clamp(Math.round(num(op.splitPitch, 60)), 1, 127);
          const hi = src.notes.filter((n) => n.pitch >= at), lo = src.notes.filter((n) => n.pitch < at);
          if (!hi.length || !lo.length) throw new Error(`all notes are ${hi.length ? "at or above" : "below"} the split pitch`);
          const part = (notes, name, instrument, suffix) => cleanLayer({ ...clone(src), id: uniqueId(`${src.id}-${suffix}`), name: str(name, `${src.name} ${suffix === "upper" ? "High" : "Low"}`).slice(0, 40),
            instrument: instrument ? normalizeInstrument(instrument) : src.instrument, notes, locked: false, solo: false }, ir.layers.length);
          const upper = part(hi, op.upperName, op.upperInstrument, "upper");
          ir.layers.push(upper); // reserve its id before the lower part picks one
          const lower = part(lo, op.lowerName, op.lowerInstrument, "lower");
          ir.layers.pop();
          const i = ir.layers.indexOf(src);
          ir.layers.splice(i + (keep ? 1 : 0), keep ? 0 : 1, upper, lower);
          badges.push({ kind: "add", text: `${upper.name} · ${layerLabel(upper)}`, layerId: upper.id }, { kind: "add", text: `${lower.name} · ${layerLabel(lower)}`, layerId: lower.id });
          if (!keep) badges.push({ kind: "remove", text: src.name });
          applied.push(op); break;
        }
        case "copy_section": {
          const from = findSection(ir, op.fromSectionId), to = findSection(ir, op.toSectionId);
          if (!from || !to) throw new Error("no such section");
          if (from.id === to.id) throw new Error("source and target are the same section");
          const merge = op.mode === "merge";
          const list = targets(op);
          const fromLen = from.end - from.start, toLen = to.end - to.start;
          for (const l of list) {
            if (isDrumLayer(l)) {
              const s0 = Math.round(from.start * 4), t0 = Math.round(to.start * 4);
              const hits = tileHits(l.drumHits.filter((h) => hitIn(h, from)).map((h) => ({ ...h, step: h.step - s0 })), Math.round(fromLen * 4), Math.round(toLen * 4)).map((h) => ({ ...h, step: h.step + t0 }));
              l.drumHits = dedupeHits([...l.drumHits.filter((h) => merge || !hitIn(h, to)), ...hits]);
            } else {
              const notes = tileNotes(l.notes.filter((n) => noteIn(n, from)).map((n) => ({ ...n, start: n.start - from.start })), fromLen, toLen).map((n) => ({ ...n, start: n.start + to.start }));
              const kept = l.notes.filter((n) => merge || !noteIn(n, to));
              l.notes = [...kept, ...notes.filter((n) => !kept.some((k) => k.pitch === n.pitch && Math.abs(k.start - n.start) < EPS))].sort(byStart);
            }
            badges.push({ kind: "edit", text: `${l.name} · ${from.name} to ${to.name}`, layerId: l.id });
          }
          if (list.length) applied.push(op); break;
        }
        case "clear_section": {
          const sec = findSection(ir, op.sectionId);
          if (!sec) throw new Error("no such section");
          const list = targets(op);
          for (const l of list) {
            if (isDrumLayer(l)) l.drumHits = l.drumHits.filter((h) => !hitIn(h, sec));
            else l.notes = l.notes.filter((n) => !noteIn(n, sec));
            badges.push({ kind: "edit", text: `${l.name} · cleared ${sec.name}`, layerId: l.id });
          }
          if (list.length) applied.push(op); break;
        }
        case "edit_sections": {
          const spans = sectionSpans(ir);
          const plan = spans.map((s) => ({ section: { id: s.id, name: s.name, bars: s.bars, energy: s.energy, ...(s.chords ? { chords: s.chords } : {}) }, src: s }));
          const action = str(op.action).toLowerCase();
          const sec = action === "insert" ? null : findSection(ir, op.sectionId);
          if (action !== "insert" && !sec) throw new Error("no such section");
          const idx = sec ? spans.findIndex((s) => s.id === sec.id) : -1;
          const blocked = (sp) => { const held = override ? [] : lockedContentIn(ir, sp); if (held.length) { for (const l of held) guard(l, op); return true; } return false; };
          if (action === "insert") {
            const name = str(op.name, "Section").slice(0, 24) || "Section";
            let id = slug(op.sectionId) || slug(name) || "section";
            while (plan.some((e) => e.section.id === id)) id = `${id}-2`;
            const at = clamp(Math.round(num(op.index, plan.length)), 0, plan.length);
            plan.splice(at, 0, { section: { id, name, bars: clamp(Math.round(num(op.bars, 4)), 1, 256), energy: clamp(Math.round(num(op.energy, DEFAULT_ENERGY)), 0, 100) }, src: null });
            remapSections(ir, plan);
            badges.push({ kind: "meta", text: `Inserted ${name}` });
          } else if (action === "delete") {
            if (plan.length < 2) throw new Error("a song needs at least one section");
            if (blocked(sec)) break;
            plan.splice(idx, 1);
            remapSections(ir, plan);
            badges.push({ kind: "meta", text: `Deleted ${sec.name}` });
          } else if (action === "move") {
            const to = clamp(Math.round(num(op.toIndex, NaN)), 0, plan.length - 1);
            if (!Number.isFinite(to)) throw new Error("toIndex is required");
            if (to === idx) break;
            const [e] = plan.splice(idx, 1); plan.splice(to, 0, e);
            remapSections(ir, plan);
            badges.push({ kind: "meta", text: `Moved ${sec.name}` });
          } else if (action === "resize") {
            const bars = clamp(Math.round(num(op.bars, NaN)), 1, 256);
            if (!Number.isFinite(bars)) throw new Error("bars is required");
            if (bars === sec.bars) break;
            if (bars < sec.bars && blocked({ start: sec.start + bars * meterBeats(ir.meter), end: sec.end })) break;
            plan[idx].section.bars = bars;
            remapSections(ir, plan);
            badges.push({ kind: "meta", text: `${sec.name} ${bars} ${bars === 1 ? "bar" : "bars"}` });
          } else if (action === "rename") {
            const name = str(op.name).trim().slice(0, 24);
            if (!name) throw new Error("name is required");
            ir.sections[idx] = { ...ir.sections[idx], name };
            badges.push({ kind: "meta", text: `${sec.name} renamed ${name}` });
          } else throw new Error("action must be insert, delete, move, resize or rename");
          applied.push(op); break;
        }
        case "set_section_energy": {
          const sec = findSection(ir, op.sectionId);
          if (!sec) throw new Error("no such section");
          const energy = num(op.energy, NaN);
          if (!Number.isFinite(energy)) throw new Error("energy must be a number 0..100");
          const e = clamp(Math.round(energy), 0, 100), old = sec.energy;
          ir.sections = ir.sections.map((s) => (s.id === sec.id ? { ...s, energy: e } : s));
          if (op.scaleVelocity === true && e !== old) {
            // Gentle: +30 energy is about +15% velocity, so dynamics move without flattening into 127.
            const f = 1 + (e - old) / 200;
            for (const l of targets({ op: op.op, layerId: focusLayer && find(focusLayer) && !isStem(find(focusLayer)) ? focusLayer : undefined })) {
              if (isDrumLayer(l)) l.drumHits = l.drumHits.map((h) => (hitIn(h, sec) ? { ...h, vel: clamp(Math.round(h.vel * f), 1, 127) } : h));
              else l.notes = l.notes.map((n) => (noteIn(n, sec) ? { ...n, vel: clamp(Math.round(n.vel * f), 1, 127) } : n));
            }
          }
          badges.push({ kind: "meta", text: `${sec.name} energy ${e}` });
          applied.push(op); break;
        }
        case "set_bus": {
          const picked = {};
          for (const k of ["warmth", "space", "glue", "sidechain"]) if (op[k] !== undefined) picked[k] = op[k];
          if (!Object.keys(picked).length) throw new Error("give warmth, space, glue or sidechain (0..100)");
          ir.bus = normalizeBus({ ...ir.bus, ...picked });
          badges.push({ kind: "meta", text: `Bus ${Object.keys(picked).map((k) => `${k} ${ir.bus[k]}`).join(", ")}` });
          applied.push(op); break;
        }
        case "set_layer_fx": {
          const layer = find(op.layerId);
          if (!layer) throw new Error("no such layer");
          if (!guard(layer, op)) break;
          const picked = {};
          for (const k of LAYER_FX_KEYS) if (op[k] !== undefined) picked[k] = op[k];
          if (!Object.keys(picked).length) throw new Error(`give one of ${LAYER_FX_KEYS.join(", ")}`);
          layer.fx = normalizeFx({ ...layer.fx, ...picked });
          badges.push({ kind: "edit", text: `${layer.name} · fx`, layerId: layer.id });
          applied.push(op); break;
        }
        case "set_drum_piece": {
          const layer = find(op.layerId ?? op.layer);
          if (!layer) throw new Error("no such layer");
          if (!isDrumLayer(layer)) throw new Error("not a drum layer");
          const voice = str(op.voice ?? op.drum).toLowerCase();
          if (!DRUM_SET.has(voice)) throw new Error(`voice must be one of ${[...DRUM_SET].join(", ")}`);
          if (!guard(layer, op)) break;
          const pieces = { ...(layer.drumPieces || {}) };
          if (op.reset === true) delete pieces[voice];
          else {
            const given = Object.fromEntries(PIECE_KEYS.filter((k) => op[k] !== undefined).map((k) => [k, op[k]]));
            if (!Object.keys(given).length) throw new Error(`give reset or one of ${PIECE_KEYS.join(", ")}`);
            // A value set back to its default (tune 0, muted false) clears that field instead of storing it.
            const merged = { ...(pieces[voice] || {}), ...given };
            for (const k of ["muted", "solo"]) if (merged[k] !== true) delete merged[k];
            pieces[voice] = merged;
          }
          const clean = cleanDrumPieces(pieces);
          if (clean) layer.drumPieces = clean; else delete layer.drumPieces;
          badges.push({ kind: "edit", text: `${op.reset === true ? "Reset" : "Sculpted"} ${voice} on ${layer.name}`, layerId: layer.id });
          applied.push(op); break;
        }
        case "set_synth_patch": {
          const layer = find(op.layerId ?? op.layer);
          if (!layer) throw new Error("no such layer");
          if (isStem(layer) || isDrumLayer(layer)) throw new Error("synth patches go on note layers");
          if (!guard(layer, op)) break;
          const preset = op.preset !== undefined ? str(op.preset).trim().toLowerCase() : "";
          if (op.preset !== undefined && !SYNTH_PRESET_IDS.includes(preset)) throw new Error(`preset must be one of ${SYNTH_PRESET_IDS.join(", ")}`);
          const given = SYNTH_GROUPS.filter((g) => op[g] && typeof op[g] === "object");
          if (!preset && !given.length && op.setInstrument !== true) throw new Error(`give preset or one of ${SYNTH_GROUPS.join(", ")}`);
          // A new preset starts from its own defaults: earlier tweaks belong to the old sound and are dropped.
          const base = preset && preset !== layer.synth?.preset ? { preset } : { ...(layer.synth || {}), ...(preset ? { preset } : {}) };
          for (const g of given) base[g] = { ...(base[g] || {}), ...op[g] };
          const synth = cleanSynthPatch(base);
          if (synth) layer.synth = synth; else delete layer.synth;
          if (op.setInstrument === true) layer.instrument = "synth_plugin";
          const name = synth?.preset ? titleCase(synth.preset.replace(/_/g, " ")) : "3xOsc";
          badges.push({ kind: "edit", text: `${name} synth on ${layer.name}`, layerId: layer.id });
          applied.push(op); break;
        }
        case "apply_groove": {
          const sp = opSpan(ir, op);
          const list = targets(op);
          for (const l of list) {
            const g = cleanGroove({ ...l.groove, ...Object.fromEntries(["strumMs", "humanizeMs"].filter((k) => op[k] !== undefined).map((k) => [k, op[k]])) }, op.swing !== undefined ? op.swing : l.swing);
            l.groove = g; l.swing = g.swing;
            // Swing stays a playback setting (layer.swing); strum and humanize are written into the notes.
            if (!isDrumLayer(l) && (g.strumMs || g.humanizeMs)) {
              const inside = l.notes.filter((n) => noteIn(n, sp));
              const moved = humanizeLayerNotes(inside, { swing: 0, strumMs: g.strumMs, humanizeMs: g.humanizeMs, bpm: ir.bpm, seed: `${l.id}:${sp.start}` })
                .map((n) => ({ ...n, start: clamp(n.start, sp.start, Math.max(sp.start, sp.end - 1 / 64)) }));
              l.notes = [...l.notes.filter((n) => !noteIn(n, sp)), ...moved].sort(byStart);
            }
            badges.push({ kind: "edit", text: `${l.name} · groove${sp.name ? ` ${sp.name}` : ""}`, layerId: l.id });
          }
          if (list.length) applied.push(op); break;
        }
        case "apply_chord_progression":
        case "generate_bassline":
        case "generate_drum_groove": {
          const kind = op.op === "apply_chord_progression" ? "chords" : op.op === "generate_bassline" ? "bass" : "drums";
          const style = kind === "chords" ? str(op.voicing, "piano") : str(op.style, kind === "bass" ? "root" : "pop");
          const allowed = kind === "chords" ? VOICINGS : kind === "bass" ? BASS_STYLES : DRUM_STYLES;
          if (!allowed.includes(style)) throw new Error(`${kind === "chords" ? "voicing" : "style"} must be one of ${allowed.join(", ")}`);
          if (kind !== "drums" && !(typeof op.chords === "string" ? op.chords.trim() : Array.isArray(op.chords) && op.chords.length)) throw new Error("chords are required");
          const sp = opSpan(ir, op);
          const target = generatorTarget(op, kind);
          if (target === null) break;
          const seed = target?.id || slug(op.layerId) || kind;
          const bpb = meterBeats(ir.meter), spans = sectionSpans(ir);
          const parts = spans.map((s) => ({ ...s, start: Math.max(s.start, sp.start), end: Math.min(s.end, sp.end), full: s.end }))
            .filter((s) => s.end > s.start + EPS);
          const energyOf = (s) => clamp(num(op.energy, s.energy), 0, 100);
          if (kind === "drums") {
            // A fill closes every section that is generated to its end, except the song's last one, unless `fill` says.
            const hits = parts.flatMap((s) => {
              const reachesEnd = s.end >= s.full - EPS, isLast = s.full >= totalBeats(ir) - EPS;
              const fill = !reachesEnd ? false : op.fill === undefined ? !isLast : op.fill;
              return buildDrumGroove({ spanStartStep: Math.round(s.start * 4), spanSteps: Math.round((s.end - s.start) * 4), style, energy: energyOf(s), fill, stepsPerBar: stepsPerBar(ir), seed });
            });
            const layer = target || addGeneratedLayer(op, kind, style);
            layer.drumHits = dedupeHits([...layer.drumHits.filter((h) => !hitIn(h, sp)), ...hits]);
          } else {
            const notes = parts.flatMap((s) => (kind === "chords"
              ? buildChordProgression({ chords: op.chords, spanStart: s.start, spanBeats: s.end - s.start, voicing: style, octave: num(op.octave, 4), energy: energyOf(s), meterBeats: bpb, key: ir.key })
              : buildBassline({ chords: op.chords, spanStart: s.start, spanBeats: s.end - s.start, style, energy: energyOf(s), meterBeats: bpb, key: ir.key })));
            if (!notes.length) throw new Error("no readable chords");
            const layer = target || addGeneratedLayer(op, kind, style);
            layer.notes = [...layer.notes.filter((n) => !noteIn(n, sp)), ...notes.map(cleanNote).filter(Boolean)].sort(byStart);
          }
          const layer = target || ir.layers[ir.layers.length - 1];
          const label = kind === "chords" ? style.replace(/_/g, " ") : `${style.replace(/_/g, " ")} ${kind === "bass" ? "bass" : "groove"}`;
          badges.push({ kind: target ? "edit" : "add", text: `${layer.name} · ${label}${sp.name ? ` ${sp.name}` : ""}`, layerId: layer.id });
          applied.push(op); break;
        }
        case "commit_note":
          message = str(op.message).slice(0, 140) || message;
          applied.push(op); break;
        default:
          skipped.push({ op: str(op.op), reason: "unknown op" });
      }
    } catch (e) {
      skipped.push({ op: str(op.op), ...(op.layerId != null ? { layerId: str(op.layerId) } : {}), reason: String(e?.message || e) });
    }
  }
  ir = normalize(ir);
  badges.splice(0, badges.length, ...foldBadges(badges));
  if (!message) message = badges.filter((b) => b.kind !== "lock").map((b) => b.text).join(", ").slice(0, 140) || "Update";
  return { ir, applied, skipped, badges, message };
}

// One badge per layer: an added layer hides its own section edits; edits of one layer list their sections once.
function foldBadges(list) {
  const out = [], byLayer = new Map();
  for (const b of list) {
    if (!b.layerId) { if (!out.some((x) => x.kind === b.kind && x.text === b.text)) out.push(b); continue; }
    const prev = byLayer.get(b.layerId);
    if (!prev) { const copy = { ...b }; byLayer.set(b.layerId, copy); out.push(copy); continue; }
    if (prev.kind === "add") continue;
    if (b.kind === "add") { Object.assign(prev, b); continue; }
    const [name, ...rest] = prev.text.split(" · ");
    const extra = b.text.split(" · ").slice(1).join(" · ");
    const parts = rest.join(" · ").split(", ").filter(Boolean);
    if (extra && !parts.includes(extra)) parts.push(extra);
    prev.text = parts.length ? `${name} · ${parts.join(", ")}` : name;
  }
  return out;
}

// ---------------------------------------------------------------- history (per-project isolated versions)
const memoryStorage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

function makeBranch(label = "Untitled Vibe", working = null, extra = {}) {
  return {
    seq: 0,
    head: null,
    currentV: null,
    from: null,
    label: str(label, "Untitled Vibe").slice(0, 60),
    updatedAt: Number(extra.updatedAt) || 0,
    working: normalize(working || createSong({ title: label && label !== "main" ? label : "Untitled Vibe" })),
    commits: {},
    ...extra,
  };
}

// Migrate legacy v1 state (one shared global seq + flat commits map) into isolated per-project v1, v2, ... histories.
function migrateHistoryState(saved) {
  if (!saved || typeof saved !== "object" || !saved.branches || typeof saved.branches !== "object") {
    const main = makeBranch("Untitled Vibe");
    return { schema: 2, branches: { main }, current: { branch: "main", v: null }, working: normalize(clone(main.working)), chat: [] };
  }
  const hasV2 = saved.schema === 2 || Object.values(saved.branches).every((b) => b && typeof b === "object" && b.commits && typeof b.commits === "object");
  if (hasV2) {
    const branches = {};
    for (const [id, raw] of Object.entries(saved.branches)) {
      if (!raw || typeof raw !== "object") continue;
      const commits = raw.commits && typeof raw.commits === "object" ? raw.commits : {};
      let maxN = Number(raw.seq) || 0;
      for (const c of Object.values(commits)) if (c && Number(c.n) > maxN) maxN = Number(c.n);
      const head = raw.head && commits[raw.head] ? raw.head : null;
      const currentV = raw.currentV && commits[raw.currentV] ? raw.currentV : head;
      const label = str(raw.label, id === "main" ? "Untitled Vibe" : id).slice(0, 60);
      const baseIr = raw.working || (currentV ? commits[currentV]?.ir : null) || (head ? commits[head]?.ir : null);
      branches[id] = {
        seq: maxN,
        head,
        currentV,
        from: raw.from || null,
        label,
        updatedAt: Number(raw.updatedAt) || Number(commits[head]?.at) || 0,
        working: normalize(baseIr ? clone(baseIr) : createSong({ title: label !== "main" ? label : "Untitled Vibe" })),
        commits,
      };
    }
    if (!Object.keys(branches).length) branches.main = makeBranch("Untitled Vibe");
    const curBranch = saved.current?.branch && branches[saved.current.branch] ? saved.current.branch : Object.keys(branches)[0];
    const b = branches[curBranch];
    const curV = saved.current?.v && b.commits[saved.current.v] ? saved.current.v : b.currentV;
    b.currentV = curV || null;
    const working = normalize(saved.working || b.working);
    b.working = normalize(clone(working));
    return { schema: 2, branches, current: { branch: curBranch, v: curV || null }, working, chat: Array.isArray(saved.chat) ? saved.chat : [] };
  }

  // Legacy v1 -> v2 migration: each branch gets its own clean v1..vK sequence with zero cross-project sharing.
  const legacyCommits = saved.commits && typeof saved.commits === "object" ? saved.commits : {};
  const branches = {};
  const idMaps = {}; // branchId -> Map<oldV, newV>
  for (const [id, raw] of Object.entries(saved.branches)) {
    if (!raw || typeof raw !== "object") continue;
    const chain = [];
    const seen = new Set();
    for (let ov = raw.head; ov && !seen.has(ov); ov = legacyCommits[ov]?.parent) {
      seen.add(ov);
      const c = legacyCommits[ov];
      if (!c) break;
      chain.unshift(c);
    }
    const commits = {};
    const map = new Map();
    let prev = null;
    chain.forEach((oldC, idx) => {
      const n = idx + 1;
      const nv = `v${n}`;
      map.set(oldC.v, nv);
      commits[nv] = { ...clone(oldC), v: nv, n, branch: id, parent: prev, ir: normalize(clone(oldC.ir)) };
      prev = nv;
    });
    idMaps[id] = map;
    const head = prev;
    const label = str(raw.label, id === "main" ? "Untitled Vibe" : id).slice(0, 60);
    const headIr = head ? commits[head].ir : null;
    branches[id] = {
      seq: chain.length,
      head,
      currentV: head,
      from: null,
      label,
      updatedAt: Number(raw.updatedAt) || Number(commits[head]?.at) || 0,
      working: normalize(headIr ? clone(headIr) : createSong({ title: label !== "main" ? label : "Untitled Vibe" })),
      commits,
    };
  }
  if (!Object.keys(branches).length) branches.main = makeBranch("Untitled Vibe");
  const curBranch = saved.current?.branch && branches[saved.current.branch] ? saved.current.branch : Object.keys(branches)[0];
  const b = branches[curBranch];
  const mappedV = saved.current?.v ? idMaps[curBranch]?.get(saved.current.v) : null;
  const curV = mappedV && b.commits[mappedV] ? mappedV : b.head;
  b.currentV = curV || null;
  const working = normalize(saved.working || b.working);
  b.working = normalize(clone(working));
  return { schema: 2, branches, current: { branch: curBranch, v: curV || null }, working, chat: Array.isArray(saved.chat) ? saved.chat : [] };
}

export class VibeHistory {
  constructor(storage = globalThis.localStorage || memoryStorage(), key = STORAGE_KEY) {
    this.storage = storage; this.key = key;
    let saved = null;
    try { saved = JSON.parse(storage.getItem(key) || "null"); } catch {}
    const wasLegacy = Boolean(saved && saved.schema !== 2 && saved.commits && saved.branches);
    this.s = migrateHistoryState(saved);
    if (wasLegacy) this.save();
  }

  _branch(id = this.branch) {
    if (!this.s.branches[id]) this.s.branches[id] = makeBranch(id === "main" ? "Untitled Vibe" : id);
    return this.s.branches[id];
  }

  save() {
    const b = this._branch();
    b.working = normalize(clone(this.s.working));
    b.currentV = this.s.current.v;
    try { this.storage.setItem(this.key, JSON.stringify(this.s)); }
    catch {
      for (const id of Object.keys(this.s.branches)) {
        const n = Object.keys(this.s.branches[id].commits).length;
        if (n > 2) this.prune(Math.floor(n / 2), id);
      }
      try { this.storage.setItem(this.key, JSON.stringify(this.s)); } catch {}
    }
  }

  get working() { return this.s.working; }
  set working(ir) {
    const norm = normalize(ir);
    this.s.working = norm;
    this._branch().working = normalize(clone(norm));
  }
  get branch() { return this.s.current.branch; }
  get version() { return this.s.current.v; }
  get branches() { return Object.keys(this.s.branches); }
  get chat() { return this.s.chat; }
  commitOf(v, branch = this.branch) {
    if (!v) return null;
    return this.s.branches[branch]?.commits?.[v] || null;
  }
  isHead() { return this.s.current.v === this.s.branches[this.branch]?.head; }

  // Commits strictly within one project, oldest first.
  log(branch = this.branch) {
    const b = this.s.branches[branch];
    if (!b) return [];
    const out = [];
    const seen = new Set();
    for (let v = b.head; v && !seen.has(v); v = b.commits[v]?.parent) {
      seen.add(v);
      const c = b.commits[v];
      if (!c) break;
      out.unshift(c);
    }
    return out;
  }

  // Commit a new version strictly inside the active project (its own v1, v2, v3... counter).
  commit(ir, message, extra = {}) {
    if (this.s.current.v && !this.isHead() && !extra.onHead) this.fork({ silent: true });
    const b = this._branch();
    const n = ++b.seq;
    const v = `v${n}`;
    const parent = extra.onHead ? (b.head || this.s.current.v) : this.s.current.v;
    const { onHead, ...restExtra } = extra;
    const norm = normalize(clone(ir));
    const c = { v, n, branch: this.branch, parent: parent && b.commits[parent] ? parent : null, message: str(message, "Update").slice(0, 140), at: Date.now(), ir: norm, renders: [], ...restExtra };
    b.commits[v] = c;
    b.head = v;
    b.currentV = v;
    b.updatedAt = c.at;
    if (norm.title && norm.title !== "Untitled Vibe") b.label = norm.title.slice(0, 60);
    this.s.current.v = v;
    this.s.working = normalize(clone(norm));
    b.working = normalize(clone(norm));
    if (Object.keys(b.commits).length > MAX_COMMITS) this.prune(Object.keys(b.commits).length - MAX_COMMITS, this.branch);
    this.save();
    return c;
  }

  // Switch project or checkout a specific version strictly inside that project (never leaks commits across projects).
  checkout(branch, v) {
    const prevId = this.branch;
    const prev = this.s.branches[prevId];
    if (prev) {
      prev.working = normalize(clone(this.s.working));
      prev.currentV = this.s.current.v;
    }
    if (!this.s.branches[branch]) branch = Object.keys(this.s.branches)[0] || "main";
    const b = this._branch(branch);
    const explicit = Boolean(v && b.commits[v]);
    const target = explicit ? v : (b.currentV && b.commits[b.currentV] ? b.currentV : b.head);
    this.s.current = { branch, v: target || null };
    b.currentV = target || null;
    if (explicit) {
      this.s.working = normalize(clone(b.commits[target].ir));
    } else if (target && b.commits[target]) {
      this.s.working = normalize(clone(branch === prevId ? b.commits[target].ir : (b.working || b.commits[target].ir)));
    } else {
      this.s.working = normalize(clone(b.working || createSong({ title: b.label && b.label !== "main" ? b.label : "Untitled Vibe" })));
    }
    b.working = normalize(clone(this.s.working));
    this.save();
    return this.s.current;
  }

  // Fork into an independent project carrying a deep-copied, self-contained v1..vK history up to current.v.
  fork({ silent = false, label = null } = {}) {
    const src = this._branch();
    let i = 1;
    while (this.s.branches[`fork-${i}`]) i++;
    const name = `fork-${i}`;
    const curTitle = this.s.working?.title || this.branchLabel(this.branch);
    const chain = [];
    const seen = new Set();
    for (let ov = this.s.current.v; ov && !seen.has(ov); ov = src.commits[ov]?.parent) {
      seen.add(ov);
      const c = src.commits[ov];
      if (!c) break;
      chain.unshift(c);
    }
    const commits = {};
    let prev = null;
    chain.forEach((oldC, idx) => {
      const n = idx + 1;
      const nv = `v${n}`;
      commits[nv] = { ...clone(oldC), v: nv, n, branch: name, parent: prev };
      prev = nv;
    });
    const newTitle = str(label || `${curTitle} Copy`).slice(0, 60);
    this.s.branches[name] = {
      seq: chain.length,
      head: prev,
      currentV: prev,
      from: prev,
      label: newTitle,
      updatedAt: Date.now(),
      working: normalize(clone(this.s.working)),
      commits,
    };
    this.s.current = { branch: name, v: prev };
    if (!silent) this.save();
    return name;
  }

  // A separate saved song/project in the left sidebar: completely isolated empty v1.. history, human title.
  newBranch(label) {
    const prev = this.s.branches[this.branch];
    if (prev) {
      prev.working = normalize(clone(this.s.working));
      prev.currentV = this.s.current.v;
    }
    let i = 1;
    while (this.s.branches[`track-${i}`]) i++;
    const name = `track-${i}`;
    const title = str(label, "Untitled Vibe").slice(0, 60);
    const song = createSong({ title });
    this.s.branches[name] = makeBranch(title, song, { updatedAt: Date.now() });
    this.s.current = { branch: name, v: null };
    this.s.working = normalize(clone(song));
    this.save();
    return name;
  }

  // First-class human project list for the left sidebar (newest first; never exposes raw "main" / "track-1" ids).
  projects() {
    const out = [];
    for (const [id, b] of Object.entries(this.s.branches)) {
      const head = b.head ? b.commits[b.head] : null;
      const active = id === this.branch;
      const ir = active ? this.s.working : (b.working || head?.ir || null);
      const rawLabel = b.label && b.label !== "main" ? b.label : "";
      const title = (ir?.title && ir.title !== "Untitled Vibe" ? ir.title : "") || rawLabel || ir?.title || "Untitled Song";
      const versions = this.log(id);
      const updatedAt = b.updatedAt || head?.at || 0;
      out.push({
        id,
        title,
        bpm: ir?.bpm || 90,
        key: ir?.key || "A minor",
        layerCount: ir?.layers?.length || 0,
        versionCount: versions.length,
        headV: b.head || null,
        currentV: active ? this.version : (b.currentV || b.head || null),
        updatedAt,
        active,
      });
    }
    out.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.versionCount - a.versionCount) || (a.id < b.id ? -1 : 1));
    return out;
  }

  renameProject(id, title) {
    const b = this.s.branches[id]; if (!b) return false;
    const clean = str(title, "").trim().slice(0, 60);
    if (!clean) return false;
    b.label = clean;
    b.updatedAt = Date.now();
    if (b.head && b.commits[b.head]?.ir) b.commits[b.head].ir.title = clean;
    if (b.working) b.working.title = clean;
    if (id === this.branch) this.s.working.title = clean;
    this.save();
    return true;
  }

  duplicateProject(id, { fromV = null, title = null } = {}) {
    const src = this.s.branches[id]; if (!src) return null;
    const vRef = fromV && src.commits[fromV] ? fromV : src.head;
    const srcIr = vRef ? src.commits[vRef].ir : (id === this.branch ? this.s.working : (src.working || createSong()));
    const baseTitle = str(title || `${srcIr.title || this.branchLabel(id)} Copy`).trim().slice(0, 60);
    const nextIr = normalize(clone({ ...srcIr, title: baseTitle }));
    const newId = this.newBranch(baseTitle);
    this.commit(nextIr, fromV ? `Copied from ${fromV}` : `Copy of ${srcIr.title || "song"}`);
    return newId;
  }

  deleteProject(id) {
    if (!this.s.branches[id]) return false;
    const keys = Object.keys(this.s.branches);
    if (keys.length <= 1) { this.reset(); return true; }
    delete this.s.branches[id];
    if (this.branch === id) {
      const next = this.projects()[0]?.id || Object.keys(this.s.branches)[0];
      this.s.current.branch = next;
      this.checkout(next, null);
    } else {
      this.save();
    }
    return true;
  }

  restoreVersion(v) {
    const c = this.commitOf(v); if (!c) return null;
    return this.commit(c.ir, `Restored ${v}`, { onHead: true });
  }

  branchLabel(name) {
    const b = this.s.branches[name];
    const headTitle = b?.head ? b.commits[b.head]?.ir?.title : "";
    if (b?.label && b.label !== "main") return b.label;
    if (headTitle && headTitle !== "Untitled Vibe") return headTitle;
    return name === "main" ? "Untitled Song" : name.replace("fork-", "Copy ");
  }

  hasRender(id) {
    return this.allCommits().some((c) => (c.renders || []).some((r) => r.id === id));
  }
  allCommits() {
    const out = [];
    for (const b of Object.values(this.s.branches)) {
      for (const c of Object.values(b?.commits || {})) out.push(c);
    }
    return out;
  }

  addRender(v, render, branch = this.branch) {
    const c = this.commitOf(v, branch); if (!c) return;
    c.renders = [render, ...(c.renders || []).filter((r) => r.id !== render.id)].slice(0, 6);
    this.save();
  }
  updateRender(id, fields) {
    for (const b of Object.values(this.s.branches)) {
      for (const c of Object.values(b.commits || {})) {
        for (const r of c.renders || []) if (r.id === id) Object.assign(r, fields);
      }
    }
    this.save();
  }

  pushChat(msg) { this.s.chat.push(msg); if (this.s.chat.length > 80) this.s.chat.splice(0, this.s.chat.length - 80); this.save(); }
  clearChat() { this.s.chat = []; this.save(); }

  // Drop the oldest non-head commits strictly within one project.
  prune(count, branch = this.branch) {
    const b = this.s.branches[branch];
    if (!b) return;
    const order = Object.values(b.commits).sort((a, z) => a.n - z.n);
    for (const c of order) {
      if (count <= 0) break;
      if (c.v === b.head || c.v === b.currentV || (branch === this.branch && c.v === this.s.current.v)) continue;
      for (const o of Object.values(b.commits)) if (o.parent === c.v) o.parent = c.parent;
      delete b.commits[c.v]; count--;
    }
  }

  reset() {
    const main = makeBranch("Untitled Vibe");
    this.s = { schema: 2, branches: { main }, current: { branch: "main", v: null }, working: normalize(clone(main.working)), chat: [] };
    this.save();
  }
}

// ---------------------------------------------------------------- exporters
const TONICS = { C: 1, D: 1, E: 1, F: 1, G: 1, A: 1, B: 1 };
export function keyParts(key) {
  const m = str(key, "C major").trim().match(/^([A-Ga-g])\s*([#b♯♭]?)\s*(.*)$/);
  if (!m || !TONICS[m[1].toUpperCase()]) return { tonic: "C", acc: "", mode: "major" };
  const acc = m[2] === "♯" ? "#" : m[2] === "♭" ? "b" : m[2];
  const word = m[3].trim().toLowerCase();
  const mode = !word || word.startsWith("maj") || word === "ionian" ? "major" : word === "m" || word.startsWith("min") || word === "aeolian" ? "minor" : word;
  return { tonic: m[1].toUpperCase(), acc, mode };
}
export function keyToAbc(key) {
  const { tonic, acc, mode } = keyParts(key);
  const suffix = mode === "major" ? "" : mode === "minor" ? "m" : mode.slice(0, 3);
  return `${tonic}${acc}${suffix}`;
}
export function keyToKeyscale(key) {
  const { tonic, acc, mode } = keyParts(key);
  return `${tonic}${acc === "#" ? "♯" : acc === "b" ? "♭" : ""} ${mode === "major" || mode === "minor" ? mode : "minor"}`;
}

export const activeLayers = (ir) => ir.layers.filter((l) => !l.muted && !isStem(l));
export const melodicLayers = (ir) => ir.layers.filter((l) => !isDrumLayer(l));

// Multi-voice ABC score from the active melodic layers, in the service's own style.
export function songIrToAbc(input) {
  const ir = normalize(input);
  const bpb = meterBeats(ir.meter);
  const layers = activeLayers(ir).filter((l) => !isDrumLayer(l) && l.notes.length);
  const voices = (layers.length ? layers : [{ id: "1", name: "Melody", notes: [] }]).map((l, i) => {
    const avg = l.notes.length ? l.notes.reduce((a, n) => a + n.pitch, 0) / l.notes.length : 60;
    const head = `name="${l.name.replace(/"/g, "")}" snm="${l.name.replace(/"/g, "").slice(0, 4)}"${avg < 53 ? " clef=bass" : ""}`;
    return { id: String(i + 1), head, notes: l.notes.map((n) => ({ pitch: n.pitch, start: n.start / 4, dur: n.dur / 4 })) };
  });
  const model = { tempo: ir.bpm, key: keyToAbc(ir.key), meter: ir.meter, bars: Array(totalBars(ir)).fill(bpb / 4), voices, chords: [], chordVoice: 0 };
  return toABC(model).replace(/^T:$/m, `T:${ir.title.replace(/\n/g, " ")}`);
}

const layerPhrase = (l) => {
  if (l.promptPhrase) return l.promptPhrase;
  if (isDrumLayer(l)) return DRUM_KIT_MAP[l.drumKit]?.prompt || "drums";
  return INSTRUMENT_MAP[l.instrument]?.prompt || l.instrument;
};

// Rich English caption for ACE Music: the song's vibe DNA plus every active layer's sound.
export function songIrToCaption(input) {
  const ir = normalize(input);
  const phrases = [];
  for (const l of activeLayers(ir)) { const p = layerPhrase(l).trim(); if (p && !phrases.some((x) => x.toLowerCase() === p.toLowerCase())) phrases.push(p); }
  const dna = ir.vibeDna.trim().replace(/[.\s]+$/, "");
  const parts = [];
  if (dna) parts.push(dna);
  if (phrases.length) parts.push(phrases.join(", "));
  parts.push(`${Math.round(ir.bpm)} BPM, ${keyToKeyscale(ir.key)}`);
  if (!ir.lyrics.trim()) parts.push("instrumental");
  return parts.join(", ").replace(/\s*\u2014\s*/g, " - ");
}

export function songSeconds(input) {
  const ir = normalize(input);
  return (totalBeats(ir) * 60) / ir.bpm;
}

// Human-readable musical diff between two Song IR snapshots (used by Version History compare).
export function diffSongs(irA, irB) {
  const a = normalize(irA || {}), b = normalize(irB || {});
  const items = [];
  if (a.bpm !== b.bpm) items.push(`${a.bpm} -> ${b.bpm} BPM`);
  if (a.key !== b.key) items.push(`${a.key} -> ${b.key}`);
  const mapA = new Map(a.layers.map((l) => [l.id, l]));
  const mapB = new Map(b.layers.map((l) => [l.id, l]));
  for (const [id, lb] of mapB) if (!mapA.has(id)) items.push(`+ ${lb.name}`);
  for (const [id, la] of mapA) if (!mapB.has(id)) items.push(`- ${la.name}`);
  for (const [id, lb] of mapB) {
    const la = mapA.get(id); if (!la) continue;
    const sig = (l) => JSON.stringify([l.instrument, l.drumKit, l.notes?.length, l.drumHits?.length, l.notes?.slice(0, 6), l.drumHits?.slice(0, 6), Math.round((l.volume || 0) * 100)]);
    if (sig(la) !== sig(lb)) items.push(`~ ${lb.name}`);
  }
  const secA = new Map(a.sections.map((s) => [s.id, s]));
  for (const sb of b.sections) {
    const sa = secA.get(sb.id);
    if (!sa) items.push(`+ ${sb.name}`);
    else if (sa.energy !== sb.energy) items.push(`${sb.name} ${sa.energy} -> ${sb.energy}`);
  }
  return { items, summary: items.length ? items.slice(0, 4).join(" · ") + (items.length > 4 ? ` +${items.length - 4}` : "") : "Identical mix" };
}

// Short text a later turn can read instead of the full patch.
export function patchSummary(result) {
  const parts = result.badges.map((b) => (b.kind === "add" ? `+ ${b.text}` : b.kind === "remove" ? `- ${b.text}` : b.kind === "lock" ? `${b.text} (locked)` : `~ ${b.text}`));
  return `${result.message}${parts.length ? ` [${parts.join("; ")}]` : ""}`;
}

// A parsed score (abc.js fromABC: times in whole notes) as Song IR notes in beats: one entry per voice that has
// notes, in score order. Every voice moves by the same whole number of bars so the first note lands in bar 1 and
// the voices stay together. With lengthBeats, notes past that length are dropped and the last ones are cut to fit.
export function scoreToLayerNotes(model, { lengthBeats = null, vel = 96 } = {}) {
  const bpb = meterBeats(model?.meter || "4/4");
  const voices = (Array.isArray(model?.voices) ? model.voices : []).map((v, idx) => ({
    idx, head: String(v?.head || ""), notes: (v?.notes || []).filter((n) => Number.isFinite(n?.pitch) && Number.isFinite(n?.start) && n.dur > 0),
  })).filter((v) => v.notes.length);
  if (!voices.length) return [];
  const first = Math.min(...voices.flatMap((v) => v.notes.map((n) => n.start * 4)));
  const shift = Math.floor(first / bpb + 1e-9) * bpb;
  const limit = Number.isFinite(lengthBeats) && lengthBeats > 0 ? lengthBeats : null;
  return voices.map((v) => {
    const notes = [];
    for (const n of v.notes) {
      const start = +(n.start * 4 - shift).toFixed(4);
      let dur = +(n.dur * 4).toFixed(4);
      if (start < 0) continue;
      if (limit != null) { if (start >= limit - 1e-9) continue; dur = Math.min(dur, +(limit - start).toFixed(4)); }
      notes.push({ pitch: Math.round(n.pitch), start, dur, vel: Number.isFinite(n.vel) ? n.vel : vel });
    }
    notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    const name = (v.head.match(/name="([^"]+)"/)?.[1] || v.head.match(/snm="([^"]+)"/)?.[1] || "").replace(/\.$/, "").trim();
    return { idx: v.idx, name, notes };
  }).filter((v) => v.notes.length);
}

// The voice with the most notes: the part that carries the music when only one layer is wanted.
export const richestVoice = (voices) => voices.reduce((a, b) => (b.notes.length > a.notes.length ? b : a), voices[0]);

// Sections for a song with no arrangement yet: one part up to 8 bars, otherwise parts of 8 (the last up to 10).
export function partSections(bars) {
  if (bars <= 8) return [{ id: "part-1", name: "Part 1", bars }];
  const out = [];
  for (let left = bars, i = 1; left > 0; i++) { const take = left <= 10 ? left : 8; out.push({ id: `part-${i}`, name: `Part ${i}`, bars: take }); left -= take; }
  return out;
}
