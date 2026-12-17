// Sol4 Atmosphere XY Morph + Sentinel Macro Binds + Context Preview + Scoped Mutate.
// Zero-dependency ES module using Overtone's shared theory, instrument, drum, and DSP catalogs.

import { parseKey, isInScale, snapToScale, parseChord } from "./theory.js";
import { INSTRUMENTS, INSTRUMENT_MAP, normalizeInstrument } from "./sound.js";
import { DRUM_KITS, DRUM_KIT_MAP } from "./drums.js";
import { normalizeFx, normalizeBus } from "./dsp.js";

const TWO_PI = Math.PI * 2;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const fin = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const r3 = (v) => Math.round(v * 1000) / 1000;
const r4 = (v) => Math.round(v * 10000) / 10000;
const mod12 = (n) => ((n % 12) + 12) % 12;
const deepClone = (x) => JSON.parse(JSON.stringify(x));

function meterBeats(meter) {
  const m = String(meter ?? "4/4").match(/(\d+)\s*\/\s*(\d+)/);
  if (!m) return 4;
  const n = clamp(Number(m[1]) || 4, 1, 32);
  const d = clamp(Number(m[2]) || 4, 1, 32);
  return (n * 4) / d;
}

// ---------------------------------------------------------------- deterministic PRNG
function hashSeed(seed, salt = "") {
  let h = 2166136261 >>> 0;
  const text = `${seed ?? 1}:${salt}`;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h === 0 ? 0x6d2b79f5 : h >>> 0;
}

function makeRng(seed, salt = "") {
  let state = hashSeed(seed, salt);
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const range = (lo, hi) => lo + next() * (hi - lo);
  const pick = (arr) => arr[Math.floor(next() * arr.length) % arr.length];
  return { next, range, pick };
}

// ---------------------------------------------------------------- Sol4 Atmosphere XY & Macros
export const ATMOSPHERE_MACROS = Object.freeze(["tension", "scatter", "diffuse"]);

export const ATMOSPHERE_CORNERS = Object.freeze({
  intimate: Object.freeze({
    id: "intimate", label: "Intimate", x: 0, y: 0,
    tension: 0.12, scatter: 0.15, diffuse: 0.22,
    summary: "Close, warm, dry and focused",
  }),
  driving: Object.freeze({
    id: "driving", label: "Driving", x: 1, y: 0,
    tension: 0.84, scatter: 0.28, diffuse: 0.18,
    summary: "Tight, bright, forward punch and grit",
  }),
  dreamy: Object.freeze({
    id: "dreamy", label: "Dreamy", x: 0, y: 1,
    tension: 0.22, scatter: 0.74, diffuse: 0.88,
    summary: "Lush, wide, floating reverb and shimmer",
  }),
  explosive: Object.freeze({
    id: "explosive", label: "Explosive", x: 1, y: 1,
    tension: 0.94, scatter: 0.86, diffuse: 0.78,
    summary: "Huge, saturated, wide cinematic energy",
  }),
});

export function xyToAtmosphere(x = 0.5, y = 0.5) {
  const cx = clamp(fin(x, 0.5), 0, 1);
  const cy = clamp(fin(y, 0.5), 0, 1);

  const w00 = (1 - cx) * (1 - cy); // intimate
  const w10 = cx * (1 - cy);       // driving
  const w01 = (1 - cx) * cy;       // dreamy
  const w11 = cx * cy;             // explosive

  const c00 = ATMOSPHERE_CORNERS.intimate;
  const c10 = ATMOSPHERE_CORNERS.driving;
  const c01 = ATMOSPHERE_CORNERS.dreamy;
  const c11 = ATMOSPHERE_CORNERS.explosive;

  const tension = r4(c00.tension * w00 + c10.tension * w10 + c01.tension * w01 + c11.tension * w11);
  const scatter = r4(c00.scatter * w00 + c10.scatter * w10 + c01.scatter * w01 + c11.scatter * w11);
  const diffuse = r4(c00.diffuse * w00 + c10.diffuse * w10 + c01.diffuse * w01 + c11.diffuse * w11);

  const weights = {
    intimate: r4(w00),
    driving: r4(w10),
    dreamy: r4(w01),
    explosive: r4(w11),
  };
  let dominant = "intimate";
  let best = -1;
  for (const [k, w] of Object.entries(weights)) {
    if (w > best) { best = w; dominant = k; }
  }

  return { x: r4(cx), y: r4(cy), tension, scatter, diffuse, weights, dominant };
}

export function computeAtmosphereDsp(atmo = {}) {
  const src = (atmo && typeof atmo === "object" && atmo.tension == null && atmo.scatter == null && atmo.diffuse == null && (atmo.x != null || atmo.y != null))
    ? xyToAtmosphere(atmo.x, atmo.y)
    : (atmo && typeof atmo === "object" ? atmo : {});

  const tension = clamp(fin(src.tension, 0.4), 0, 1);
  const scatter = clamp(fin(src.scatter, 0.4), 0, 1);
  const diffuse = clamp(fin(src.diffuse, 0.4), 0, 1);

  // Tasteful musical mapping from the 3 human macros to studio DSP controls
  const brightness = r4(clamp((tension - 0.35) * 0.68 + (scatter - 0.4) * 0.14 - diffuse * 0.12, -0.45, 0.65));
  const drive = r4(clamp((tension ** 1.55) * 0.48 + scatter * 0.05, 0, 0.58));
  const stereoWidth = r4(clamp(0.76 + scatter * 0.36 + diffuse * 0.30, 0.65, 1.5));
  const reverbWet = r4(clamp(0.06 + diffuse * 0.52 + scatter * 0.08, 0.04, 0.72));
  const delayWet = r4(clamp(scatter * 0.36 + diffuse * 0.10, 0, 0.5));
  const chorusWet = r4(clamp(scatter * 0.26 + diffuse * 0.18, 0, 0.48));
  const dynamicsPunch = r4(clamp((tension - 0.3) * 0.62 - diffuse * 0.24, -0.35, 0.6));

  // Direct studio master-bus delta suggestions (aligned with dsp.js BUS_DEFAULTS 0..100 scale)
  const busDeltas = {
    warmth: Math.round(clamp((0.45 - tension) * 24 + diffuse * 12, -20, 28)),
    space: Math.round(clamp((diffuse - 0.35) * 58 + scatter * 10, -24, 48)),
    glue: Math.round(clamp((tension - 0.35) * 38 - diffuse * 10, -20, 32)),
  };

  return {
    tension: r4(tension),
    scatter: r4(scatter),
    diffuse: r4(diffuse),
    brightness,
    drive,
    stereoWidth,
    reverbWet,
    delayWet,
    chorusWet,
    dynamicsPunch,
    busDeltas,
  };
}

export function stepOrbit(tSec = 0, mode = "breathe", speed = 0.25, opts = {}) {
  const t = fin(tSec, 0);
  const spd = clamp(fin(speed, 0.25), 0, 4);
  const cx = clamp(fin(opts.centerX, 0.5), 0, 1);
  const cy = clamp(fin(opts.centerY, 0.5), 0, 1);
  const radius = clamp(fin(opts.radius, 0.28), 0, 0.5);
  const phase = (t * spd * TWO_PI) % TWO_PI;
  const m = String(mode || "breathe").toLowerCase();

  let x = cx;
  let y = cy;
  if (m === "still" || m === "off" || spd === 0) {
    return { ...xyToAtmosphere(cx, cy), phase: 0, mode: "still" };
  } else if (m === "orbit") {
    const w = t * spd * TWO_PI;
    x = clamp(cx + radius * Math.cos(w), 0, 1);
    y = clamp(cy + radius * Math.sin(w), 0, 1);
  } else if (m === "drift") {
    const w = t * spd * TWO_PI;
    x = clamp(cx + radius * (0.62 * Math.sin(w * 0.71) + 0.38 * Math.cos(w * 0.43 + 1.1)), 0, 1);
    y = clamp(cy + radius * (0.58 * Math.cos(w * 0.53) + 0.42 * Math.sin(w * 0.89 + 0.6)), 0, 1);
  } else {
    // Default: "breathe" - gentle asymmetric inhale/exhale figure-8 swell
    const w = t * spd * TWO_PI;
    x = clamp(cx + radius * 0.72 * Math.sin(w), 0, 1);
    y = clamp(cy + radius * (0.78 * Math.sin(w * 0.5 + 0.35) + 0.22 * Math.cos(w)), 0, 1);
  }

  return { ...xyToAtmosphere(x, y), phase: r4(phase < 0 ? phase + TWO_PI : phase), mode: m === "orbit" || m === "drift" ? m : "breathe" };
}

// ---------------------------------------------------------------- Sentinel-style Macro Binds
function shapeCurve(u, curve) {
  const c = String(curve || "linear").toLowerCase();
  if (c === "exp" || c === "exponential") {
    const k = 3.0;
    return (Math.exp(k * u) - 1) / (Math.exp(k) - 1);
  }
  if (c === "log" || c === "logarithmic") {
    const k = 9.0;
    return Math.log(1 + k * u) / Math.log(1 + k);
  }
  if (c === "smooth" || c === "scurve") {
    return u * u * (3 - 2 * u);
  }
  if (c === "inv" || c === "inverse") {
    return 1 - u;
  }
  return u;
}

export function evaluateMacroBinds(value01, binds) {
  const u = clamp(fin(value01, 0), 0, 1);
  if (!Array.isArray(binds)) return [];
  const out = [];
  for (const b of binds) {
    if (!b || typeof b !== "object" || !b.param) continue;
    const min = fin(b.min, 0);
    const max = fin(b.max, 1);
    const curve = String(b.curve || "linear").toLowerCase();
    const norm = shapeCurve(u, curve);
    const value = r4(min + (max - min) * norm);
    out.push({
      targetLayerId: b.targetLayerId ?? "master",
      param: String(b.param),
      value,
      normalized: r4(norm),
      curve,
      min,
      max,
    });
  }
  return out;
}

// ---------------------------------------------------------------- Sol4 Context Preview (Spacebar)
function degreeMidi(scalePcs, rootMidi, degreeIdx) {
  const len = scalePcs.length;
  const octShift = Math.floor(degreeIdx / len);
  const idx = ((degreeIdx % len) + len) % len;
  const pc = scalePcs[idx];
  const rootPc = scalePcs[0];
  let semi = mod12(pc - rootPc);
  if (idx > 0 && semi === 0) semi = 12;
  return clamp(rootMidi + semi + octShift * 12, 0, 127);
}

function buildDiatonicTriad(scalePcs, baseRootMidi, degreeOffset, includeSeventh = false) {
  const notes = [
    degreeMidi(scalePcs, baseRootMidi, degreeOffset),
    degreeMidi(scalePcs, baseRootMidi, degreeOffset + 2),
    degreeMidi(scalePcs, baseRootMidi, degreeOffset + 4),
  ];
  if (includeSeventh) notes.push(degreeMidi(scalePcs, baseRootMidi, degreeOffset + 6));
  return notes;
}

function resolvePreviewRole(opts) {
  const rawRole = String(opts.role || opts.layer?.role || "").toLowerCase();
  const rawInst = String(opts.instrument || opts.layer?.instrument || "").toLowerCase();
  if (rawRole === "drums" || rawInst === "drums" || (opts.drumKit && !rawInst)) return "drums";
  const instId = rawInst ? normalizeInstrument(rawInst) : "";
  const meta = INSTRUMENT_MAP[instId];
  if (rawRole === "bass" || meta?.category === "bass") return "bass";
  if (rawRole === "lead" || rawRole === "melody" || rawRole === "strings" || rawRole === "vocals"
    || ["lead", "supersaw", "hyperlead", "violin", "flute", "sax", "cello", "acid303", "brass"].includes(instId)) {
    return "lead";
  }
  if (rawRole === "pad" || ["juno", "strings", "choir", "synthbrass"].includes(instId)) return "pad";
  if (rawRole === "guitar" || meta?.category === "guitars") return "guitar";
  return "keys";
}

function buildPreviewDrumGroove(drumKit, bars, bpb, bpm) {
  const spb = Math.max(4, Math.round(bpb * 4));
  const totalSteps = spb * bars;
  const kit = DRUM_KIT_MAP[drumKit] ? drumKit : "lofi";
  const hits = [];
  const add = (step, drum, vel) => {
    if (step >= 0 && step < totalSteps) hits.push({ step, drum, vel: clamp(Math.round(vel), 1, 127) });
  };

  for (let bar = 0; bar < bars; bar++) {
    const o = bar * spb;
    if (kit === "house" || kit === "synthwave") {
      for (let beat = 0; beat < Math.floor(bpb); beat++) add(o + beat * 4, "kick", 112);
      if (spb >= 16) {
        add(o + 4, "clap", 102);
        add(o + 12, "clap", 106);
      }
      for (let s = 2; s < spb; s += 4) add(o + s, "oh", 82);
      for (let s = 0; s < spb; s += 2) if (s % 4 !== 2) add(o + s, "ch", 62);
    } else if (kit === "trap808" || kit === "phonk") {
      add(o + 0, "kick", 118);
      if (spb >= 12) add(o + 10, "kick", 104);
      if (spb >= 16) add(o + 8, "snare", 108);
      if (spb >= 16) add(o + 8, "clap", 92);
      for (let s = 0; s < spb; s += 2) add(o + s, "ch", s % 4 === 0 ? 82 : 64);
      if (bar === bars - 1 && spb >= 16) add(o + 14, "ch", 74);
    } else if (kit === "jazz") {
      add(o + 0, "kick", 84);
      if (spb >= 12) add(o + 10, "kick", 72);
      for (let s = 0; s < spb; s += 4) add(o + s, "ride", 88);
      for (let s = 3; s < spb; s += 8) add(o + s, "ride", 68);
      if (spb >= 16) { add(o + 4, "rim", 76); add(o + 12, "rim", 82); }
    } else {
      // Classic musical studio groove (lofi, rock, indie, acoustic, dnb, metal, orchestral)
      add(o + 0, "kick", 110);
      if (spb >= 12) add(o + 10, "kick", bpm >= 135 ? 102 : 94);
      if (spb >= 16) {
        add(o + 4, "snare", 104);
        add(o + 12, "snare", 108);
        if (bar === bars - 1) add(o + 15, "snare", 52); // tasteful ghost pickup
      } else if (spb >= 8) {
        add(o + 4, "snare", 104);
      }
      for (let s = 0; s < spb; s += 2) {
        add(o + s, "ch", s % 4 === 0 ? 80 : 60);
      }
      if (bar === bars - 1 && spb >= 16) add(o + 14, "oh", 76);
    }
  }
  hits.sort((a, b) => a.step - b.step || a.drum.localeCompare(b.drum));
  return hits;
}

export function buildContextPreviewNotes(ir = {}, opts = {}) {
  const keyStr = String(ir?.key || opts.key || "C major");
  const meter = String(ir?.meter || opts.meter || "4/4");
  const bpm = clamp(fin(ir?.bpm, fin(ir?.tempo, fin(opts.bpm, 120))), 40, 240);
  const bpb = meterBeats(meter);
  const bars = clamp(Math.round(fin(opts.bars, 2)), 1, 4);
  const durationBeats = bars * bpb;
  const durationSec = r4((durationBeats * 60) / bpm);

  const role = resolvePreviewRole(opts);
  const drumKit = opts.drumKit || opts.layer?.drumKit || "lofi";
  const instrument = role === "drums"
    ? "drums"
    : normalizeInstrument(opts.instrument || opts.layer?.instrument || (role === "bass" ? "synthbass" : role === "lead" ? "lead" : "piano"));

  if (role === "drums") {
    return {
      kind: "drums",
      role: "drums",
      instrument: "drums",
      drumKit,
      key: keyStr,
      bpm,
      tempo: bpm,
      meter,
      bars,
      durationBeats,
      durationSec,
      notes: [],
      drumHits: buildPreviewDrumGroove(drumKit, bars, bpb, bpm),
    };
  }

  const parsed = parseKey(keyStr);
  const { rootPc, scalePcs } = parsed;
  const octOffset = clamp(Math.round(fin(opts.octaveOffset, 0)), -2, 2) * 12;
  const notes = [];
  const pushNote = (pitch, start, dur, vel) => {
    const snapped = isInScale(pitch, keyStr) ? clamp(Math.round(pitch), 0, 127) : snapToScale(pitch, keyStr);
    if (start < durationBeats - 1e-6) {
      notes.push({
        pitch: snapped,
        start: r4(Math.max(0, start)),
        dur: r4(Math.min(dur, Math.max(0.125, durationBeats - start))),
        vel: clamp(Math.round(vel), 1, 127),
      });
    }
  };

  // Optional first two chord roots from the song's own sections if they live in the key
  const sectionChords = Array.isArray(ir?.sections?.[0]?.chords)
    ? ir.sections[0].chords.map((c) => parseChord(c, keyStr)).filter(Boolean)
    : [];

  if (role === "bass") {
    // Root-fifth-subdominant groove anchored in comfortable bass octave (MIDI 36..52)
    const bassRoot = 36 + rootPc + octOffset;
    const fifth = degreeMidi(scalePcs, bassRoot, 4);
    const subdom = sectionChords[1] && scalePcs.includes(sectionChords[1].rootPc)
      ? clamp(36 + sectionChords[1].rootPc + octOffset, 32, 54)
      : degreeMidi(scalePcs, bassRoot, 3);
    const subdomFifth = degreeMidi(scalePcs, bassRoot, 0) + 12;

    for (let bar = 0; bar < bars; bar++) {
      const o = bar * bpb;
      const r = bar % 2 === 0 ? bassRoot : subdom;
      const hi = bar % 2 === 0 ? fifth : subdomFifth;
      pushNote(r, o + 0, 0.9, 106);
      if (bpb >= 2) pushNote(r, o + 1.5, 0.45, 86);
      if (bpb >= 3) pushNote(hi, o + 2.0, 0.9, 96);
      if (bpb >= 4) pushNote(r + 12 <= 60 ? r + 12 : hi, o + 3.5, 0.45, 84);
    }
  } else if (role === "lead") {
    // Expressive singing motif with contour, leap, and stepwise resolution in key
    const baseOct = instrument === "cello" ? 48 : (instrument === "flute" || instrument === "violin" ? 72 : 60);
    const rootMidi = baseOct + rootPc + octOffset;
    const motifDegrees = [0, 2, 4, 5, 4, 2, 1, 0];
    const motifTimes = [0, 0.75, 1.5, 2.5, 3.25, 4.0, 5.0, 6.0];
    const motifDurs = [0.65, 0.65, 0.9, 0.65, 0.65, 0.9, 0.85, 1.75];
    const motifVels = [92, 98, 108, 102, 94, 96, 88, 96];

    for (let i = 0; i < motifDegrees.length; i++) {
      const st = motifTimes[i];
      if (st >= durationBeats) break;
      const pitch = degreeMidi(scalePcs, rootMidi, motifDegrees[i]);
      pushNote(pitch, st, motifDurs[i], motifVels[i]);
    }
  } else {
    // Keys / Guitar / Pad / World: arpeggiated tonic -> subdominant chord voicing
    const baseOct = role === "guitar" ? 52 : 60;
    const rootMidi = baseOct + rootPc + octOffset;
    const tonicChord = buildDiatonicTriad(scalePcs, rootMidi, 0, true);
    const subdomDeg = scalePcs.length >= 4 ? 3 : 2;
    const subdomChord = buildDiatonicTriad(scalePcs, rootMidi, subdomDeg, false);
    subdomChord.push(degreeMidi(scalePcs, rootMidi, 0) + 12);

    for (let bar = 0; bar < bars; bar++) {
      const o = bar * bpb;
      const chord = bar % 2 === 0 ? tonicChord : subdomChord;
      if (role === "pad") {
        // Lush sustained voiced chord per bar
        for (let k = 0; k < chord.length; k++) {
          pushNote(chord[k], o + k * 0.04, bpb - 0.15, 84 - k * 3);
        }
      } else {
        // Musical arpeggiated chord bloom (broken eighth/quarter roll + warm anchor)
        pushNote(chord[0] - 12, o, bpb * 0.85, 86);
        const stepBeat = Math.min(0.5, bpb / (chord.length * 2));
        for (let k = 0; k < chord.length; k++) {
          pushNote(chord[k], o + k * stepBeat, Math.max(0.45, bpb * 0.55 - k * stepBeat * 0.4), 92 - k * 4);
        }
        if (bpb >= 3) {
          pushNote(chord[2], o + bpb * 0.5, bpb * 0.35, 82);
          pushNote(chord[chord.length - 1], o + bpb * 0.75, bpb * 0.25, 76);
        }
      }
    }
  }

  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return {
    kind: "notes",
    role,
    instrument,
    drumKit: null,
    key: keyStr,
    bpm,
    tempo: bpm,
    meter,
    bars,
    durationBeats,
    durationSec,
    notes,
    drumHits: [],
  };
}

// ---------------------------------------------------------------- Sol4 Scoped Mutate
const DRUM_KIT_PEERS = {
  lofi: ["indie", "jazz", "acoustic", "synthwave"],
  trap808: ["phonk", "house", "dnb", "lofi"],
  rock: ["indie", "acoustic", "metal"],
  house: ["synthwave", "trap808", "dnb"],
  dnb: ["house", "trap808", "indie"],
  metal: ["rock", "indie"],
  synthwave: ["house", "lofi", "indie"],
  phonk: ["trap808", "lofi", "dnb"],
  jazz: ["lofi", "acoustic", "indie"],
  indie: ["rock", "lofi", "acoustic"],
  acoustic: ["indie", "rock", "jazz", "lofi"],
  orchestral: ["rock", "acoustic", "jazz"],
};

const REVERB_TYPES = ["hall", "room", "plate", "gated"];

function isLayerDrums(l) {
  return l && l.sourceMode !== "stem" && (l.role === "drums" || l.instrument === "drums" || Boolean(l.drumKit && !INSTRUMENT_MAP[l.instrument]));
}

function peerInstrumentsFor(layer) {
  const curId = normalizeInstrument(layer.instrument || "piano");
  const curMeta = INSTRUMENT_MAP[curId];
  const cat = curMeta?.category || (layer.role === "bass" ? "bass" : "keys");
  const peers = INSTRUMENTS.filter((i) => i.category === cat && i.id !== curId && i.id !== "synth_plugin").map((i) => i.id);
  return peers.length ? peers : ["piano", "felt", "epiano"].filter((id) => id !== curId);
}

function mutateSoundsOnly(next, rng, changes) {
  for (const layer of next.layers) {
    if (layer.locked || layer.sourceMode === "stem") continue;

    if (isLayerDrums(layer)) {
      const curKit = DRUM_KIT_MAP[layer.drumKit] ? layer.drumKit : "lofi";
      const peers = DRUM_KIT_PEERS[curKit] || DRUM_KITS.map((k) => k.id).filter((id) => id !== curKit);
      const nextKit = rng.pick(peers);
      layer.drumKit = nextKit;
      changes.push({
        layerId: layer.id,
        layerName: layer.name || layer.id,
        field: "drumKit",
        from: curKit,
        to: nextKit,
        summary: `${layer.name || layer.id}: swapped kit ${curKit} -> ${nextKit}`,
      });

      const fx = normalizeFx(layer.fx);
      const nextTone = r3(clamp(fx.tone + rng.range(-0.14, 0.14), 0.25, 0.8));
      const nextPunch = r3(clamp(fx.punch + rng.range(-0.15, 0.25), -0.3, 0.6));
      layer.fx = { ...fx, tone: nextTone, punch: nextPunch };
      changes.push({
        layerId: layer.id,
        layerName: layer.name || layer.id,
        field: "fx",
        from: { tone: fx.tone, punch: fx.punch },
        to: { tone: nextTone, punch: nextPunch },
        summary: `${layer.name || layer.id}: sculpted drum tone/punch`,
      });
    } else {
      const prevInst = layer.instrument || "piano";
      const peers = peerInstrumentsFor(layer);
      const nextInst = rng.pick(peers);
      layer.instrument = nextInst;
      changes.push({
        layerId: layer.id,
        layerName: layer.name || layer.id,
        field: "instrument",
        from: prevInst,
        to: nextInst,
        summary: `${layer.name || layer.id}: swapped patch ${prevInst} -> ${nextInst}`,
      });

      const fx = normalizeFx(layer.fx);
      const isBass = layer.role === "bass" || INSTRUMENT_MAP[nextInst]?.category === "bass";
      const nextFx = {
        ...fx,
        tone: r3(clamp(fx.tone + rng.range(-0.14, 0.14), 0.22, 0.84)),
        chorus: isBass ? r3(clamp(rng.range(0, 0.12), 0, 0.2)) : r3(clamp(fx.chorus + rng.range(-0.1, 0.25), 0, 0.65)),
        delay: isBass ? 0 : r3(clamp(fx.delay + rng.range(-0.08, 0.22), 0, 0.5)),
        reverb: isBass ? r3(clamp(rng.range(0, 0.12), 0, 0.18)) : r3(clamp(fx.reverb + rng.range(-0.08, 0.22), 0.05, 0.62)),
        reverbType: rng.pick(REVERB_TYPES),
      };
      layer.fx = nextFx;
      changes.push({
        layerId: layer.id,
        layerName: layer.name || layer.id,
        field: "fx",
        from: { tone: fx.tone, chorus: fx.chorus, delay: fx.delay, reverb: fx.reverb },
        to: { tone: nextFx.tone, chorus: nextFx.chorus, delay: nextFx.delay, reverb: nextFx.reverb },
        summary: `${layer.name || layer.id}: refreshed FX chain (${nextFx.reverbType})`,
      });
    }
  }
}

function mutateControlsOnly(next, rng, changes) {
  let panSide = rng.next() < 0.5 ? -1 : 1;
  for (const layer of next.layers) {
    if (layer.locked) continue;

    const prevVol = fin(layer.volume, 0.8);
    const nextVol = r3(clamp(prevVol + rng.range(-0.09, 0.09), 0.25, 0.98));
    layer.volume = nextVol;

    const fx = normalizeFx(layer.fx);
    const centered = isLayerDrums(layer) || layer.role === "bass" || INSTRUMENT_MAP[layer.instrument]?.category === "bass";
    const nextPan = centered ? 0 : r3(clamp(panSide * rng.range(0.12, 0.42), -0.55, 0.55));
    if (!centered) panSide *= -1;
    const nextWidth = centered ? r3(clamp(fx.width + rng.range(-0.08, 0.08), 0.8, 1.15)) : r3(clamp(fx.width + rng.range(-0.15, 0.28), 0.75, 1.4));
    const nextRev = centered ? r3(clamp(fx.reverb + rng.range(-0.05, 0.06), 0, 0.28)) : r3(clamp(fx.reverb + rng.range(-0.08, 0.16), 0.04, 0.6));

    layer.fx = { ...fx, pan: nextPan, width: nextWidth, reverb: nextRev };
    changes.push({
      layerId: layer.id,
      layerName: layer.name || layer.id,
      field: "mix",
      from: { volume: prevVol, pan: fx.pan, width: fx.width, reverb: fx.reverb },
      to: { volume: nextVol, pan: nextPan, width: nextWidth, reverb: nextRev },
      summary: `${layer.name || layer.id}: rebalanced vol ${prevVol} -> ${nextVol}, pan ${nextPan}`,
    });
  }

  // Subtly shift master bus and atmosphere XY/macros
  const prevBus = normalizeBus(next.bus);
  const nextBus = {
    ...prevBus,
    warmth: Math.round(clamp(prevBus.warmth + rng.range(-10, 12), 10, 85)),
    space: Math.round(clamp(prevBus.space + rng.range(-10, 14), 8, 80)),
    glue: Math.round(clamp(prevBus.glue + rng.range(-8, 10), 20, 85)),
  };
  next.bus = nextBus;

  const prevX = fin(next.atmosphere?.x, 0.5);
  const prevY = fin(next.atmosphere?.y, 0.5);
  const nextAtmo = xyToAtmosphere(
    clamp(prevX + rng.range(-0.18, 0.18), 0.05, 0.95),
    clamp(prevY + rng.range(-0.18, 0.18), 0.05, 0.95),
  );
  next.atmosphere = {
    x: nextAtmo.x,
    y: nextAtmo.y,
    tension: nextAtmo.tension,
    scatter: nextAtmo.scatter,
    diffuse: nextAtmo.diffuse,
  };
  changes.push({
    layerId: "master",
    layerName: "Master Atmosphere",
    field: "atmosphere",
    from: { x: prevX, y: prevY, bus: prevBus },
    to: { x: nextAtmo.x, y: nextAtmo.y, bus: nextBus },
    summary: `Master: shifted atmosphere (${nextAtmo.dominant}) & bus glue/space`,
  });
}

function mutateVariation(next, rng, changes) {
  const keyStr = String(next.key || "C major");
  const { scalePcs } = parseKey(keyStr);
  const bpb = meterBeats(next.meter);
  const spb = Math.max(4, Math.round(bpb * 4));

  for (const layer of next.layers) {
    if (layer.locked || layer.sourceMode === "stem") continue;

    if (isLayerDrums(layer) && Array.isArray(layer.drumHits) && layer.drumHits.length > 0) {
      const origCount = layer.drumHits.length;
      const occupied = new Set(layer.drumHits.map((h) => `${h.step}:${h.drum}`));
      let maxStep = 0;

      // Subtle velocity groove contour on non-primary hits
      for (const h of layer.drumHits) {
        if (h.step > maxStep) maxStep = h.step;
        const delta = Math.round(rng.range(-7, 7));
        h.vel = clamp(Math.round((h.vel ?? 100) + delta), 24, 125);
      }

      // Add tasteful ghost snare / rim hits on quiet offbeat 16th steps
      const bars = Math.max(1, Math.ceil((maxStep + 1) / spb));
      let addedGhosts = 0;
      for (let bar = 0; bar < bars; bar++) {
        const candidates = [bar * spb + 7, bar * spb + 9, bar * spb + 15].filter((s) => s <= maxStep + 1);
        for (const step of candidates) {
          const drum = rng.next() < 0.72 ? "snare" : "rim";
          const key = `${step}:${drum}`;
          if (!occupied.has(key) && rng.next() < 0.55) {
            layer.drumHits.push({ step, drum, vel: Math.round(rng.range(34, 54)) });
            occupied.add(key);
            addedGhosts++;
          }
        }
      }
      layer.drumHits.sort((a, b) => a.step - b.step || a.drum.localeCompare(b.drum));
      changes.push({
        layerId: layer.id,
        layerName: layer.name || layer.id,
        field: "drumHits",
        from: { count: origCount },
        to: { count: layer.drumHits.length, addedGhosts },
        summary: `${layer.name || layer.id}: added ${addedGhosts} ghost hits & velocity groove`,
      });
    } else if (Array.isArray(layer.notes) && layer.notes.length > 0) {
      const isBass = layer.role === "bass" || INSTRUMENT_MAP[layer.instrument]?.category === "bass";
      const origNotes = layer.notes;
      const nextNotes = [];
      let octaveShifts = 0;
      let passingAdded = 0;

      for (let i = 0; i < origNotes.length; i++) {
        const n = { ...origNotes[i] };
        const beatInBar = n.start % bpb;
        // Expressive velocity phrase arc + micro humanization
        const arc = Math.sin((beatInBar / Math.max(1, bpb)) * Math.PI) * 6;
        n.vel = clamp(Math.round((n.vel ?? 92) + arc + rng.range(-6, 6)), 28, 124);

        // Occasional octave color voicing on weak beats (keep bass downbeats grounded!)
        if (!isBass && beatInBar > 0.25 && rng.next() < 0.22) {
          const shift = n.pitch < 66 ? 12 : -12;
          const cand = n.pitch + shift;
          if (cand >= 48 && cand <= 84 && isInScale(cand, keyStr)) {
            n.pitch = cand;
            octaveShifts++;
          }
        } else if (isBass && beatInBar >= bpb * 0.5 && rng.next() < 0.25) {
          const cand = n.pitch + 12;
          if (cand <= 58 && isInScale(cand, keyStr)) {
            n.pitch = cand;
            octaveShifts++;
          }
        }

        // Occasional passing scale tone bridging long notes cleanly inside the song's key
        const nextNote = origNotes[i + 1];
        if (n.dur >= 1.0 && nextNote && nextNote.start > n.start + 0.5 && rng.next() < 0.35) {
          const dir = nextNote.pitch >= n.pitch ? 1 : -1;
          let passPitch = n.pitch + dir;
          for (let step = 1; step <= 3; step++) {
            const p = clamp(n.pitch + dir * step, 24, 96);
            if (scalePcs.includes(mod12(p)) && p !== n.pitch) {
              passPitch = p;
              break;
            }
          }
          passPitch = snapToScale(passPitch, keyStr);
          const passDur = r4(Math.min(0.5, n.dur * 0.35));
          const mainDur = r4(Math.max(0.25, n.dur - passDur));
          n.dur = mainDur;
          nextNotes.push(n);
          nextNotes.push({
            pitch: passPitch,
            start: r4(n.start + mainDur),
            dur: passDur,
            vel: clamp(Math.round(n.vel * 0.84), 28, 118),
          });
          passingAdded++;
        } else {
          nextNotes.push(n);
        }
      }

      nextNotes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      layer.notes = nextNotes;
      changes.push({
        layerId: layer.id,
        layerName: layer.name || layer.id,
        field: "notes",
        from: { count: origNotes.length },
        to: { count: nextNotes.length, octaveShifts, passingAdded },
        summary: `${layer.name || layer.id}: ${octaveShifts} octave colorings, ${passingAdded} passing scale notes`,
      });
    }
  }
}

export function mutateSongScoped(ir, scope = "variation", seed = 1) {
  if (!ir || typeof ir !== "object") {
    throw new Error("mutateSongScoped requires a valid Song IR object");
  }
  const normalizedScope = ["sounds_only", "controls_only", "variation"].includes(scope) ? scope : "variation";
  const next = deepClone(ir);
  if (!Array.isArray(next.layers)) next.layers = [];

  // Record locked layers explicitly so callers can show lock badges
  const skipped = [];
  for (const layer of next.layers) {
    if (layer?.locked === true) {
      skipped.push({ layerId: layer.id, layerName: layer.name || layer.id, reason: "locked" });
    }
  }

  const changes = [];
  const rng = makeRng(seed, `mutate:${normalizedScope}`);

  if (normalizedScope === "sounds_only") {
    mutateSoundsOnly(next, rng, changes);
  } else if (normalizedScope === "controls_only") {
    mutateControlsOnly(next, rng, changes);
  } else {
    mutateVariation(next, rng, changes);
  }

  // Hard invariant: strictly preserve tempo/bpm, key, and meter verbatim
  if ("bpm" in ir) next.bpm = ir.bpm;
  if ("tempo" in ir) next.tempo = ir.tempo;
  if ("key" in ir) next.key = ir.key;
  if ("meter" in ir) next.meter = ir.meter;

  return {
    ir: next,
    changes,
    skipped,
    scope: normalizedScope,
    seed,
  };
}
